import TelegramBot from 'node-telegram-bot-api';
import { spawn } from 'child_process';
import logger from './logger.js';

const TOKEN = process.env.TOKEN;
const USER_ID = process.env.USER_ID;

if (!TOKEN || !USER_ID) {
  logger.error('Missing required environment variables', null, {
    missing: !TOKEN ? 'TOKEN' : 'USER_ID',
  });
  process.exit(1);
}

const POLL_INTERVAL = 300;
const MAX_CONSECUTIVE_ERRORS = 10;
let consecutiveErrors = 0;
let connected = false;

class PollingBot extends TelegramBot {
  getUpdates(...args) {
    // Successful long polls usually return an empty array, with no message event.
    return super.getUpdates(...args).then((updates) => {
      if (!connected || consecutiveErrors) {
        logger.info('Telegram polling connected', { previousErrors: consecutiveErrors });
      }
      connected = true;
      consecutiveErrors = 0;
      this.options.polling.interval = POLL_INTERVAL;
      return updates;
    });
  }
}

const bot = new PollingBot(TOKEN, {
  polling: {
    autoStart: true,
    interval: POLL_INTERVAL,
    params: { timeout: 30 },
  },
});

bot.on('polling_error', (error) => {
  consecutiveErrors++;
  const status = error.response?.statusCode;
  const retryAfter = Number(error.response?.body?.parameters?.retry_after);
  const backoff = Math.min(60000, 1000 * 2 ** Math.min(consecutiveErrors - 1, 6));
  const delay = Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.max(backoff, retryAfter * 1000)
    : backoff;
  bot.options.polling.interval = delay;
  logger.telegram.error('polling_error', error, {
    errorCode: error.code,
    status,
    consecutiveErrors,
    delay,
  });

  // Restarting cannot fix a gateway outage or shorten Telegram's rate limit.
  if (status === 429 || (status >= 500 && status < 600)) return;
  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    logger.error('Repeated Telegram polling errors, restarting', null, { consecutiveErrors });
    process.exit(1);
  }
});

// Handle webhook errors
bot.on('webhook_error', (error) => {
  logger.telegram.error('webhook_error', error);
});

bot.on('error', (error) => {
  logger.telegram.error('bot_error', error);
});

logger.info('Telegram bot started successfully', {
  polling: true,
});

// Lock to prevent multiple simultaneous sync operations
let isSyncing = false;

// Business sync waiting for the ICS SMS code: the next code-like message is piped to its stdin
let awaitingCode = null;

// GO syncs the personal card to Lunch Money; GO 💼 (only when configured)
// syncs the business card to bonnetje
const GO_KEYBOARD = {
  inline_keyboard: [[
    { text: 'GO', callback_data: 'go_button' },
    ...(process.env.BUSINESS_ICS_EMAIL ? [{ text: 'GO 💼', callback_data: 'go_business' }] : []),
  ]],
};

// Handle incoming messages
bot.on('message', (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const username = msg.from.username || 'unknown';
  const messageText = msg.text || '(no text)';
  
  logger.info('Received message', {
    userId,
    username,
    chatId,
    messageId: msg.message_id,
    messageText: messageText.substring(0, 100),
    expectedUserId: USER_ID,
  });
  
  // Check if user is authorized
  if (userId !== USER_ID) {
    logger.warn('Unauthorized access attempt', {
      userId,
      username,
      chatId,
      expectedUserId: USER_ID,
    });
    
    logger.telegram.request('sendMessage', { chat_id: chatId, text: '🫖 I\'m a teapot' });
    bot.sendMessage(chatId, '🫖 I\'m a teapot')
      .then(() => {
        logger.debug('Teapot message sent to unauthorized user', { userId, chatId });
      })
      .catch((error) => {
        logger.telegram.error('sendMessage', error, { userId, chatId, type: 'teapot' });
      });
    return;
  }
  
  logger.info('Authorized user message received', {
    userId,
    username,
    chatId,
    messageText: messageText.substring(0, 100),
  });

  const code = messageText.replace(/\s/g, '');
  if (awaitingCode && /^\d{4,8}$/.test(code)) {
    awaitingCode.stdin.write(`${code}\n`);
    awaitingCode = null;
    logger.info('SMS code passed to sync script', { userId, chatId });
    bot.sendMessage(chatId, '🔑 Code received, logging in...').catch((error) => {
      logger.telegram.error('sendMessage', error, { userId, chatId, type: 'code_received' });
    });
    return;
  }

  // Show inline keyboard with GO button
  const options = { reply_markup: GO_KEYBOARD };
  
  logger.telegram.request('sendMessage', { chat_id: chatId, text: 'Click the button to start:' });
  bot.sendMessage(chatId, 'Click the button to start:', options)
    .then((response) => {
      logger.telegram.response('sendMessage', response);
      logger.info('GO button sent successfully', {
        userId,
        chatId,
        messageId: response.message_id,
      });
    })
    .catch((error) => {
      logger.telegram.error('sendMessage', error, { userId, chatId, type: 'go_button' });
    });
});

// Handle callback queries (button clicks)
bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const userId = query.from.id.toString();
  const username = query.from.username || 'unknown';
  const messageId = query.message.message_id;
  const callbackData = query.data;
  const business = callbackData === 'go_business';
  const targetName = business ? 'bonnetje' : 'Lunch Money';
  
  logger.info('Callback query received', {
    userId,
    username,
    chatId,
    messageId,
    callbackData,
    queryId: query.id,
  });
  
  // Check if user is authorized
  if (userId !== USER_ID) {
    logger.warn('Unauthorized callback query', {
      userId,
      username,
      chatId,
      callbackData,
      expectedUserId: USER_ID,
    });
    
    logger.telegram.request('answerCallbackQuery', { 
      callback_query_id: query.id, 
      text: '🫖 I\'m a teapot',
      show_alert: true,
    });
    bot.answerCallbackQuery(query.id, {
      text: '🫖 I\'m a teapot',
      show_alert: true
    }).catch((error) => {
      logger.telegram.error('answerCallbackQuery', error, { queryId: query.id, type: 'unauthorized' });
    });
    return;
  }
  
  // Check if sync is already running
  if (isSyncing) {
    logger.warn('Sync already in progress, rejecting callback', {
      userId,
      chatId,
      callbackData,
    });
    
    logger.telegram.request('answerCallbackQuery', { 
      callback_query_id: query.id, 
      text: '⏳ Sync already in progress. Please wait...',
      show_alert: true,
    });
    await bot.answerCallbackQuery(query.id, {
      text: '⏳ Sync already in progress. Please wait...',
      show_alert: true
    }).catch((error) => {
      logger.telegram.error('answerCallbackQuery', error, { queryId: query.id, type: 'busy' });
    });
    return;
  }
  
  // Set sync lock
  isSyncing = true;
  logger.sync.start({
    userId,
    username,
    chatId,
    messageId,
    callbackData,
  });
  
  // Answer the callback query
  logger.telegram.request('answerCallbackQuery', { 
    callback_query_id: query.id, 
    text: 'Processing...',
    show_alert: false,
  });
  await bot.answerCallbackQuery(query.id, {
    text: 'Processing...',
    show_alert: false
  }).catch((error) => {
    logger.telegram.error('answerCallbackQuery', error, { queryId: query.id, type: 'processing' });
  });
  
  // Update message to show processing
  logger.telegram.request('editMessageText', { 
    chat_id: chatId, 
    message_id: messageId, 
    text: 'Processing...',
  });
  await bot.editMessageText('Processing...', {
    chat_id: chatId,
    message_id: messageId
  }).catch((error) => {
    logger.telegram.error('editMessageText', error, { chatId, messageId, type: 'processing' });
  });
  
  // Execute the sync script via bun
  const scriptPath = './scripts/sync-transactions.js';
  logger.info('Spawning sync script process', {
    scriptPath,
    cwd: '/app',
    command: 'bun run',
    target: targetName,
  });
  
  const bunProcess = spawn('bun', ['run', scriptPath], {
    cwd: '/app',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SYNC_TARGET: business ? 'bonnetje' : 'lunchmoney' },
  });
  
  logger.info('Sync script process spawned', {
    pid: bunProcess.pid,
    scriptPath,
  });
  
  let stdout = '';
  let stderr = '';
  let lastStatusMessage = 'Processing...';
  let statusUpdateInterval = null;
  let lastLogTime = Date.now();
  
  // Function to update status message
  const updateStatus = async (message) => {
    try {
      await bot.editMessageText(message, {
        chat_id: chatId,
        message_id: messageId
      });
      lastStatusMessage = message;
    } catch (error) {
      // If edit fails, just log it - we'll send final message later
      console.error('Failed to update status:', error);
    }
  };
  
  // Parse progress updates from stderr (JSON logs)
  bunProcess.stderr.on('data', async (data) => {
    const dataStr = data.toString();
    stderr += dataStr;
    const now = Date.now();

    // Log all stderr to console for Docker logs (but throttle if too verbose)
    // Always log DEBUG-level messages and step updates
    if (now - lastLogTime > 1000 || dataStr.includes('step') || dataStr.includes('DEBUG')) {
      logger.debug('Sync script stderr', {
        data: dataStr.trim().substring(0, 500),
        stderrLength: stderr.length,
      });
      lastLogTime = now;
    }

    // Try to parse JSON lines from stderr
    const lines = dataStr.split('\n').filter(line => line.trim());
    for (const line of lines) {
      try {
        const logEntry = JSON.parse(line);
        
        // Log structured sync step
        if (logEntry.step) {
          logger.sync.step(logEntry.step, logEntry.message || '', {
            ...logEntry,
            userId,
            chatId,
          });
        }
        
        if (logEntry.step === 'otp_wait') awaitingCode = bunProcess;

        if (logEntry.step && logEntry.message) {
          // Map step to user-friendly message
          let userMessage = '';
          switch (logEntry.step) {
            case 'browser_launch':
              userMessage = '🌐 Launching browser...';
              break;
            case 'page_load':
              userMessage = '📄 Loading login page...';
              break;
            case 'fill_form':
              userMessage = '✍️ Filling credentials...';
              break;
            case 'submit_form':
              userMessage = '🔐 Submitting login form...';
              break;
            case 'otp_wait':
              userMessage = '📱 ICS sent an SMS code to the business phone.\n\nSend the code here as a message.';
              break;
            case 'otp_fill':
            case 'otp_submit':
              userMessage = '⏳ Checking the SMS code...';
              break;
            case '2fa_wait':
              userMessage = business
                ? '⏳ Checking the SMS code...'
                : '⏳ Waiting for 2FA confirmation on your phone...\n\nPlease check your mobile app and approve the login.';
              break;
            case '2fa_verified':
              userMessage = '✅ 2FA confirmed!';
              break;
            case 'determine_account':
              userMessage = '🔍 Determining account...';
              break;
            case 'account_selected':
            case 'account_auto_detected':
              userMessage = `✅ ${logEntry.message}`;
              break;
            case 'fetch_account_details':
              userMessage = `🔎 ${logEntry.message}`;
              break;
            case 'fetch_transactions':
              userMessage = '💳 Fetching transactions...';
              break;
            case 'fetch_chunk':
              userMessage = `📅 ${logEntry.message}`;
              break;
            case 'chunk_complete':
              userMessage = `✅ ${logEntry.message}`;
              break;
            case 'sync_lunchmoney':
              userMessage = `📤 Syncing to Lunch Money...\n${logEntry.message}`;
              break;
            case 'sync_batch':
              userMessage = `📦 ${logEntry.message}`;
              break;
            default:
              userMessage = logEntry.message || 'Processing...';
          }
          
          if (userMessage) {
            await updateStatus(userMessage);
          }
        }
        
        // Log errors from sync script
        if (logEntry.success === false || logEntry.error) {
          logger.sync.error(logEntry.step || 'unknown', new Error(logEntry.error || 'Unknown error'), {
            ...logEntry,
            userId,
            chatId,
          });
        }
      } catch (e) {
        // Not JSON, log as plain text if it looks important
        const trimmed = line.trim();
        if (trimmed.length > 0 && !trimmed.includes('[Object') && !trimmed.includes('[Function')) {
          logger.debug('Sync script non-JSON output', {
            line: trimmed.substring(0, 200),
          });
        }
      }
    }
  });
  
  // Collect stdout (final result)
  bunProcess.stdout.on('data', (data) => {
    const dataStr = data.toString();
    stdout += dataStr;
    logger.debug('Sync script stdout', {
      data: dataStr.trim().substring(0, 500),
      stdoutLength: stdout.length,
    });
  });
  
  bunProcess.on('close', async (code) => {
    logger.info('Sync script process closed', {
      pid: bunProcess.pid,
      exitCode: code,
      stdoutLength: stdout.length,
      stderrLength: stderr.length,
      userId,
      chatId,
    });
    
    // Release sync lock
    isSyncing = false;
    if (awaitingCode === bunProcess) awaitingCode = null;

    // Clear any status update interval
    if (statusUpdateInterval) {
      clearInterval(statusUpdateInterval);
      logger.debug('Cleared status update interval');
    }
    
    let result;
    
    if (code === 0) {
      logger.info('Sync script completed successfully', {
        exitCode: code,
        stdoutLength: stdout.length,
      });
      
      // Parse JSON result from stdout
      try {
        const resultJson = JSON.parse(stdout.trim());
        logger.sync.complete(resultJson, {
          userId,
          chatId,
          messageId,
        });
        
        if (resultJson.success) {
          result = `✅ ${resultJson.message}\n\n` +
            `📊 Transactions found: ${resultJson.transactionsCount}\n` +
            `📤 Synced to ${targetName}: ${resultJson.syncedCount}\n` +
            `📅 Period: ${resultJson.fromDate} to ${resultJson.untilDate}`;
        } else {
          result = `❌ Error: ${resultJson.error || 'Unknown error'}`;
          logger.sync.error(resultJson.step || 'unknown', new Error(resultJson.error), {
            ...resultJson,
            userId,
            chatId,
          });
        }
      } catch (e) {
        logger.warn('Failed to parse sync result JSON', {
          error: e.message,
          stdout: stdout.substring(0, 500),
          userId,
          chatId,
        });
        // Fallback if JSON parsing fails
        result = `✅ Success!\n\n${stdout || 'Sync completed successfully.'}`;
      }
    } else {
      logger.error('Sync script failed', null, {
        exitCode: code,
        stdoutLength: stdout.length,
        stderrLength: stderr.length,
        stderrPreview: stderr.substring(0, 500),
        userId,
        chatId,
      });
      
      // Try to parse error from stderr
      try {
        const stderrLines = stderr.trim().split('\n').filter(l => l.trim());
        const lastLine = stderrLines[stderrLines.length - 1] || '{}';
        const errorJson = JSON.parse(lastLine);
        
        if (errorJson.error) {
          result = `❌ Error: ${errorJson.error}\n\nStep: ${errorJson.step || 'unknown'}`;
          logger.sync.error(errorJson.step || 'unknown', new Error(errorJson.error), {
            ...errorJson,
            userId,
            chatId,
          });
        } else {
          result = `❌ Error (exit code: ${code})\n\n${stderr.substring(0, 500) || 'Script execution failed.'}`;
        }
      } catch (e) {
        logger.warn('Failed to parse error JSON from stderr', {
          error: e.message,
          stderrPreview: stderr.substring(0, 500),
          userId,
          chatId,
        });
        result = `❌ Error (exit code: ${code})\n\n${stderr.substring(0, 500) || 'Script execution failed.'}`;
      }
    }
    
    // Update message with final result
    logger.telegram.request('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: result.substring(0, 100) + '...',
    });
    
    try {
      await bot.editMessageText(result, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: GO_KEYBOARD
      });
      logger.info('Final result message updated', {
        userId,
        chatId,
        messageId,
        resultLength: result.length,
      });
    } catch (error) {
      // If message edit fails (e.g., message too old), send a new message
      logger.telegram.error('editMessageText', error, {
        chatId,
        messageId,
        type: 'final_result',
        fallback: true,
      });
      
      logger.telegram.request('sendMessage', {
        chat_id: chatId,
        text: result.substring(0, 100) + '...',
      });
      
      bot.sendMessage(chatId, result, {
        reply_markup: GO_KEYBOARD
      }).then((response) => {
        logger.telegram.response('sendMessage', response);
        logger.info('Sent new message with result (edit failed)', {
          userId,
          chatId,
          newMessageId: response.message_id,
        });
      }).catch((sendError) => {
        logger.telegram.error('sendMessage', sendError, {
          chatId,
          type: 'final_result_fallback',
        });
      });
    }
  });
  
  bunProcess.on('error', async (error) => {
    // Release sync lock on error
    isSyncing = false;
    
    logger.error('Failed to spawn/execute sync script', error, {
      scriptPath,
      userId,
      chatId,
      messageId,
    });
    
    const errorMsg = `❌ Failed to execute script:\n${error.message}`;
    
    logger.telegram.request('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: errorMsg.substring(0, 100) + '...',
    });
    
    try {
      await bot.editMessageText(errorMsg, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: GO_KEYBOARD
      });
    } catch (editError) {
      logger.telegram.error('editMessageText', editError, {
        chatId,
        messageId,
        type: 'process_error',
        fallback: true,
      });
      
      logger.telegram.request('sendMessage', {
        chat_id: chatId,
        text: errorMsg.substring(0, 100) + '...',
      });
      
      bot.sendMessage(chatId, errorMsg, {
        reply_markup: GO_KEYBOARD
      }).catch((sendError) => {
        logger.telegram.error('sendMessage', sendError, {
          chatId,
          type: 'process_error_fallback',
        });
      });
    }
  });
});
