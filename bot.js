require('dotenv').config();
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const cors = require('cors');

const nodemailer = require('nodemailer');

const mailer = process.env.SMTP_EMAIL && process.env.SMTP_PASS
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.SMTP_EMAIL,
        pass: process.env.SMTP_PASS
      }
    })
  : null;

const bot = new Telegraf(process.env.BOT_TOKEN);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const ADMIN_ID = Number(process.env.ADMIN_TELEGRAM_ID);

const app = express();
app.use(cors());
app.use(express.json());

// Глобальний перехоплювач помилок Telegraf, щоб бот ніколи не падав через блокування (403)
bot.catch((err, ctx) => {
  console.error(`Помилка Telegraf для ${ctx.updateType}:`, err.message);
});

// 1. Команда /start у боті
bot.start(async (ctx) => {
  try {
    await ctx.reply(
      'Вітаємо у PLETYVO! Усе переплетено.\nНатисніть кнопку нижче, щоб відкрити каталог локальних брендів та послуг:',
      Markup.inlineKeyboard([
        [Markup.button.webApp('Відкрити PLETYVO', 'https://pletyvo.vercel.app')]
      ])
    );
  } catch (err) {
    console.error('Не вдалося надіслати привітання (можливо, користувач заблокував бота):', err.message);
  }
});

// 2. Ендпоінт для сповіщення адміна про нову картку бізнесу
app.post('/api/notify-new-business', async (req, res) => {
  const { business } = req.body;
  if (!business) return res.status(400).json({ error: 'No business data' });

  const message = 
    `🆕 <b>Нова картка у PLETYVO!</b>\n\n` +
    `🏷 <b>Назва:</b> ${business.title}\n` +
    `💰 <b>Ціна:</b> від ${business.price_min} ₴\n` +
    `📝 <b>Опис:</b> ${business.description}\n` +
    `📍 <b>Адреса:</b> ${business.address || 'Онлайн'}`;

  try {
    await bot.telegram.sendMessage(ADMIN_ID, message, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Верифікувати', `verify_${business.id}`),
          Markup.button.callback('🗑 Видалити', `delete_${business.id}`)
        ]
      ])
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Помилка надсилання адміну:', err);
    res.status(500).json({ error: err.message });
  }
});

// Сповіщення адміну про нову скаргу на профіль
app.post('/api/notify-profile-report', async (req, res) => {
  const { reportId, reportedUser, reporter, reason } = req.body;
  if (!reportedUser || !reason) {
    return res.status(400).json({ error: 'Missing report data' });
  }

  const reportedName = reportedUser.full_name || 'Користувач';
  const reportedTag = reportedUser.username ? `@${reportedUser.username}` : 'без @username';
  const reporterName = reporter?.full_name || 'Користувач';
  const reporterTag = reporter?.username ? `@${reporter.username}` : 'без @username';

  const message =
    `🚨 <b>Нова скарга на профіль!</b>\n\n` +
    `👤 <b>На кого:</b> ${reportedName} (${reportedTag})\n` +
    `🆔 <b>ID порушника:</b> <code>${reportedUser.id}</code>\n\n` +
    `🕵️ <b>Від кого:</b> ${reporterName} (${reporterTag})\n` +
    `📝 <b>Причина:</b> ${reason}\n` +
    (reportId ? `🔖 <b>ID скарги:</b> <code>${reportId}</code>` : '');

  try {
    await bot.telegram.sendMessage(ADMIN_ID, message, { parse_mode: 'HTML' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Помилка надсилання скарги адміну:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Обробка адмін-кнопок прямо в чаті Telegram
bot.action(/^verify_(.+)$/, async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return ctx.answerCbQuery('Немає прав');
  const businessId = ctx.match[1];

  await supabase.from('businesses').update({ is_verified: true }).eq('id', businessId);
  await ctx.answerCbQuery('Бізнес верифіковано!');
  await ctx.editMessageReplyMarkup({
    inline_keyboard: [[Markup.button.callback('🗑 Видалити картку', `delete_${businessId}`)]]
  });
  await ctx.reply(`✅ Статус «Перевірений бізнес» успішно видано (ID: ${businessId})`);
});

bot.action(/^delete_(.+)$/, async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return ctx.answerCbQuery('Немає прав');
  const businessId = ctx.match[1];

  await supabase.from('businesses').delete().eq('id', businessId);
  await ctx.answerCbQuery('Картку видалено!');
  await ctx.editMessageText('🗑 <b>Картку видалено модератором.</b>', { parse_mode: 'HTML' });
});

// 4. Генерація інвойсу на оплату в Telegram Stars (XTR)
app.post('/api/create-stars-invoice', async (req, res) => {
  const { businessId, userId, type, days = 1 } = req.body;
  
  const isTop = type === 'top' || type === 'promo';
  const validDays = Math.max(1, Number(days) || 1);
  const title = isTop ? `Підняття в ТОП на ${validDays} дн.` : 'Верифікація картки';
  const description = isTop 
    ? `Ваша картка відображатиметься першою у каталозі PLETYVO протягом ${validDays} дн.` 
    : 'Перевірка проєкту/бренду модератором та отримання знаку якості.';
  const starsAmount = isTop ? validDays * 15 : 100;

  // Компактний payload до 128 байт (формат: тип|businessId|days|userId)
  const shortPayload = `${isTop ? 'top' : 'verify'}|${businessId}|${validDays}|${userId || ''}`.slice(0, 128);

  try {
    const invoiceLink = await bot.telegram.createInvoiceLink({
      title,
      description,
      payload: shortPayload,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: title, amount: starsAmount }]
    });

    res.json({ invoiceLink });
  } catch (err) {
    console.error('Помилка createInvoiceLink:', err);
    res.status(500).json({ error: err.message });
  }
});

// 5. Підтвердження та обробка успішної оплати зірками
bot.on('pre_checkout_query', (ctx) => ctx.answerPreCheckoutQuery(true));

bot.on('successful_payment', async (ctx) => {
  const payment = ctx.message.successful_payment;
  const rawPayload = payment.invoice_payload;

  let type, businessId, days, userId;
  if (rawPayload.startsWith('{')) {
    const parsed = JSON.parse(rawPayload);
    type = parsed.type;
    businessId = parsed.businessId;
    days = parsed.days || 7;
    userId = parsed.userId;
  } else {
    [type, businessId, days, userId] = rawPayload.split('|');
  }

  const validDays = Math.max(1, Number(days) || 1);
  const starsAmount = payment.total_amount;

  await supabase.from('payments').insert([{
    user_id: userId || null,
    business_id: businessId,
    type: type === 'top' ? 'promo' : 'verification',
    stars_amount: starsAmount,
    telegram_payment_charge_id: payment.telegram_payment_charge_id
  }]);

  if (type === 'top' || type === 'promo') {
    const { data: currentBiz } = await supabase
      .from('businesses')
      .select('promoted_until')
      .eq('id', businessId)
      .single();

    const baseTime = currentBiz?.promoted_until && new Date(currentBiz.promoted_until) > new Date()
      ? new Date(currentBiz.promoted_until).getTime()
      : Date.now();

    const newPromotedUntil = new Date(baseTime + validDays * 24 * 60 * 60 * 1000).toISOString();

    await supabase.from('businesses').update({ promoted_until: newPromotedUntil }).eq('id', businessId);
    await ctx.reply(`✨ Оплата пройшла успішно! Вашу картку піднято в ТОП на ${validDays} дн.`);
  } else if (type === 'verify' || type === 'verification') {
    await ctx.reply('📩 Оплата заявки на верифікацію отримана! Модератор перевірить вашу картку найближчим часом.');
    await bot.telegram.sendMessage(
      ADMIN_ID,
      `⭐️ <b>Оплачена заявка на верифікацію!</b>\nID картки: <code>${businessId}</code>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('✅ Підтвердити галочку', `verify_${businessId}`),
            Markup.button.callback('🗑 Відхилити і видалити', `delete_${businessId}`)
          ]
        ])
      }
    );
  }
});

app.post('/api/notify-order-event', async (req, res) => {
  const { orderId, eventType, title, details } = req.body;
  if (!eventType) return res.status(400).json({ error: 'No eventType' });

  const { data: setting } = await supabase
    .from('admin_notification_settings')
    .select('*')
    .eq('event_key', eventType)
    .maybeSingle();

  const text = `🔔 <b>${title}</b>\nID угоди: <code>${orderId}</code>\n${details || ''}`;

  try {
    if (!setting || setting.send_telegram) {
      await bot.telegram.sendMessage(ADMIN_ID, text, { parse_mode: 'HTML' });
    }

    if (setting?.send_email && mailer && process.env.ADMIN_EMAIL) {
      await mailer.sendMail({
        from: process.env.SMTP_EMAIL,
        to: process.env.ADMIN_EMAIL,
        subject: `[PLETYVO] ${title} (#${orderId})`,
        text: `${title}\nID угоди: ${orderId}\n${details || ''}`
      });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Помилка сповіщення:', err);
    res.status(500).json({ error: err.message });
  }
});

// Команда для розсилки всім користувачам (доступна ЛИШЕ адміну)
bot.command('broadcast', async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;

  const text = ctx.message.text.replace('/broadcast', '').trim();
  if (!text) {
    return ctx.reply(
      '❌ Напишіть текст після команди.\nПриклад:\n/broadcast Привіт! У PLETYVO нове оновлення...'
    );
  }

  // Беремо всіх користувачів із Telegram ID з бази
  const { data: users, error } = await supabase
    .from('users')
    .select('telegram_id')
    .not('telegram_id', 'is', null);

  if (error || !users?.length) {
    return ctx.reply('Помилка завантаження користувачів або база порожня.');
  }

  await ctx.reply(`⏳ Починаю розсилку для ${users.length} користувачів...`);

  let success = 0;
  let failed = 0;

  for (const u of users) {
    try {
      await bot.telegram.sendMessage(u.telegram_id, text, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.webApp('Відкрити PLETYVO', 'https://pletyvo.vercel.app')]
        ])
      });
      success++;
      // Невелика пауза (50 мс), щоб Telegram не заблокував за спам
      await new Promise((r) => setTimeout(r, 50));
    } catch (err) {
      // Якщо хтось заблокував бота (помилка 403) — просто пропускаємо його
      failed++;
    }
  }

  await ctx.reply(
    `✅ <b>Розсилку завершено!</b>\n\n` +
    `Успішно надіслано: <b>${success}</b>\n` +
    `Не вдалося (заблокували бота): <b>${failed}</b>`,
    { parse_mode: 'HTML' }
  );
});

// 6. Запуск сервера та бота
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Бот та API сервера PLETYVO запущені на порту ${PORT}!`);
  bot.launch().catch((err) => console.error('Помилка запуску polling:', err));
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
