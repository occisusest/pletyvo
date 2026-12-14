require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const cors = require('cors');

const bot = new Telegraf(process.env.BOT_TOKEN);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const ADMIN_ID = Number(process.env.ADMIN_TELEGRAM_ID);

const app = express();
app.use(cors());
app.use(express.json());

// 1. Команда /start у боті
bot.start((ctx) => {
  ctx.reply(
    'Вітаємо у PLETYVO! Усе переплетено.\nНатисніть кнопку нижче, щоб відкрити каталог локальних брендів та послуг:',
    Markup.inlineKeyboard([
      [Markup.button.webApp('Відкрити PLETYVO', 'https://pletyvo.vercel.app')]
    ])
  );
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
  const { businessId, businessTitle, userId, type, days = 1 } = req.body;
  
  const isPromo = type === 'top' || type === 'promo';
  const validDays = Math.max(1, Math.min(365, Number(days) || 1));

  const title = isPromo 
    ? `Підняття в ТОП на ${validDays} дн.` 
    : 'Заявка на верифікацію бізнесу';
  const description = isPromo 
    ? `Картка «${businessTitle || ''}» відображатиметься першою у каталозі PLETYVO протягом ${validDays} дн.` 
    : 'Перевірка бізнесу модератором та отримання знаку якості.';
  
  // 15 зірок за кожен день ТОПу або 100 зірок за верифікацію
  const starsAmount = isPromo ? validDays * 15 : 100;

  try {
    const invoiceLink = await bot.telegram.createInvoiceLink({
      title,
      description,
      payload: JSON.stringify({ businessId, userId, type: isPromo ? 'top' : 'verify', days: validDays, starsAmount }),
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: title, amount: starsAmount }]
    });

    res.json({ invoiceLink });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Підтвердження та обробка успішної оплати зірками
bot.on('pre_checkout_query', (ctx) => ctx.answerPreCheckoutQuery(true));

bot.on('successful_payment', async (ctx) => {
  const payment = ctx.message.successful_payment;
  const payload = JSON.parse(payment.invoice_payload);

  await supabase.from('payments').insert([{
    user_id: payload.userId || null,
    business_id: payload.businessId,
    type: payload.type === 'top' ? 'promo' : 'verification',
    stars_amount: payload.starsAmount,
    telegram_payment_charge_id: payment.telegram_payment_charge_id
  }]);

  if (payload.type === 'top') {
    // Перевіряємо, чи вже є активний ТОП, щоб продовжити його, а не обнулити
    const { data: currentBiz } = await supabase
      .from('businesses')
      .select('promoted_until')
      .eq('id', payload.businessId)
      .single();

    const now = Date.now();
    const existingEnd = currentBiz?.promoted_until ? new Date(currentBiz.promoted_until).getTime() : 0;
    const baseTime = existingEnd > now ? existingEnd : now;
    const newPromotedUntil = new Date(baseTime + payload.days * 24 * 60 * 60 * 1000).toISOString();

    await supabase
      .from('businesses')
      .update({ promoted_until: newPromotedUntil })
      .eq('id', payload.businessId);

    await ctx.reply(`✨ Оплата (${payload.starsAmount} ⭐) пройшла! Вашу картку піднято в ТОП на ${payload.days} дн.`);
  } else if (payload.type === 'verify') {
    await ctx.reply('📩 Оплата заявки на верифікацію отримана! Модератор перевірить ваш бізнес найближчим часом.');
    await bot.telegram.sendMessage(
      ADMIN_ID,
      `⭐️ <b>Оплачена заявка на верифікацію (100 ⭐)!</b>\nID бізнесу: <code>${payload.businessId}</code>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('✅ Підтвердити галочку', `verify_${payload.businessId}`),
            Markup.button.callback('🗑 Відхилити і видалити', `delete_${payload.businessId}`)
          ]
        ])
      }
    );
  }
});
