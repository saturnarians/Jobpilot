/**
 * Points the Telegram bot at this server (docs/features/remote-apply.md §Setup).
 *
 *   pnpm telegram:webhook set     # https://<APP_ORIGIN>/api/v1/telegram/webhook with JOBPILOT_TELEGRAM_WEBHOOK_SECRET
 *   pnpm telegram:webhook info    # what Telegram has, pending updates, last delivery error
 *   pnpm telegram:webhook delete  # back to long polling (local development)
 *
 * The bot token is never printed.
 */
import { TelegramBotApi } from '../packages/telegram/src/telegram-api.ts';
import { telegramConfigFromEnv } from '../packages/composition/src/remote-apply-runtime.ts';

const action = process.argv[2] ?? 'info';
const config = telegramConfigFromEnv({ ...process.env, JOBPILOT_TELEGRAM_MODE: action === 'set' ? 'webhook' : process.env.JOBPILOT_TELEGRAM_MODE });
if (!config) {
  console.error('Set JOBPILOT_TELEGRAM_BOT_TOKEN (from @BotFather) first.');
  process.exit(1);
}
const api = new TelegramBotApi(config.token);
const me = await api.getMe();
console.log(`Bot: @${me.username}`);
if (config.botUsername && config.botUsername.toLowerCase() !== me.username.toLowerCase()) {
  console.warn(`JOBPILOT_TELEGRAM_BOT_USERNAME is ${config.botUsername}, but the token belongs to @${me.username}. Fix it so account-page links open the right bot.`);
}

if (action === 'set') {
  const origin = new URL(config.appOrigin);
  if (origin.protocol !== 'https:') {
    console.error('Telegram only delivers webhooks over HTTPS. Set APP_ORIGIN to your https origin, or use JOBPILOT_TELEGRAM_MODE=polling locally.');
    process.exit(1);
  }
  const url = new URL('/api/v1/telegram/webhook', origin).toString();
  await api.setWebhook(url, config.webhookSecret!);
  console.log(`Webhook set: ${url}`);
} else if (action === 'delete') {
  await api.deleteWebhook();
  console.log('Webhook removed. The worker can now use long polling (JOBPILOT_TELEGRAM_MODE=polling).');
} else if (action !== 'info') {
  console.error('Usage: pnpm telegram:webhook [set|info|delete]');
  process.exit(1);
}
const info = await api.getWebhookInfo();
console.log(`Webhook URL: ${info.url || '(none: long polling)'}`);
console.log(`Pending updates: ${info.pending_update_count}`);
if (info.last_error_message) console.log(`Last delivery error: ${info.last_error_message}`);
