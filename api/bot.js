import { Redis } from "@upstash/redis";

const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

async function tg(token, method, body) {
const res = await fetch("https://" + "api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function getState() {
  const stockRaw = await redis.get("nrx:stock");
  const stock = stockRaw !== null && stockRaw !== undefined ? Number(stockRaw) : 3000;
  const passRaw = await redis.get("nrx:passStock");
  const passStock = passRaw !== null && passRaw !== undefined ? Number(passRaw) : 5000;
  const seq = Number((await redis.get("nrx:seq")) || 0);
  const orders = (await redis.get("nrx:orders")) || [];
  return { stock, passStock, seq, orders };
}

function makeOrderId(seq) {
  const series = Math.floor((seq - 1) / 10000);
  const num = ((seq - 1) % 10000) + 1;
  if (series === 0) return String(num);
  return `${num}-${String.fromCharCode(64 + series)}`;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const token = process.env.BOT_TOKEN;
  const adminId = String(process.env.ADMIN_ID || "");
  const path = req.url.split("?")[0];

  // 1. Привязка вебхука Telegram: открыть https://vercel.app
  if (path === "/setup") {
    const hookUrl = `https://${req.headers.host}/webhook`;
    const r = await tg(token, "setWebhook", { url: hookUrl });
    return res.status(200).json({ ok: true, webhook: hookUrl, telegram: r });
  }

  // 2. Состояние склада и заказов для сайта
  if (path === "/api/state" && req.method === "GET") {
    const nick = String(req.query.nick || "").trim().toLowerCase();
      const { stock, passStock, orders } = await getState();
  const userOrders = nick ? orders.filter((o) => o.nick.toLowerCase() === nick) : [];
  return res.status(200).json({ stock, passStock, orders: userOrders });
  }
  if (path === "/api/avatar" && req.method === "GET") {
    const nick = String(req.query.nick || "").trim();
    if (!nick) return res.status(400).json({ ok: false });
    try {
            const uUrl = "https://" + "users." + "roblox.com" + "/v1/usernames/users";
      const uRes = await fetch(uUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernames: [nick], excludeBannedUsers: false }),
      });
      const uData = await uRes.json();
      const userId = uData?.data?.[0]?.id;
      if (!userId) return res.status(404).json({ ok: false });

            const tPath = "/v1/users/avatar-headshot?userIds=";
      const tTail = "&size=150x150&format=Png&isCircular=false";
      const tUrl = "https://" + "thumbnails." + "roblox" + ".com" + tPath + userId + tTail;

      const tRes = await fetch(tUrl);
      const tData = await tRes.json();
      const imgUrl = tData?.data?.[0]?.imageUrl || "";
            if (!imgUrl) return res.status(404).json({ ok: false });
      const imgRes = await fetch(imgUrl);
      const buf = Buffer.from(await imgRes.arrayBuffer());
      const dataUrl = "data:image/png;base64," + buf.toString("base64");
      return res.status(200).json({ ok: true, userId, imgUrl: dataUrl });
    } catch {
      return res.status(500).json({ ok: false });
    }
  }

  // 3. Приём нового заказа с сайта
if (path === "/api/order-pass" && req.method === "POST") {
  const { id = "", pass = "" } = req.body || {};
  const cleanPass = String(pass).trim().slice(0, 120);
  const state = await getState();
  const target = state.orders.find((o) => String(o.id) === String(id));
  if (!target) return res.status(404).json({ ok: false });
  const prevPass = String(target.pass || "");
  target.pass = cleanPass;
  await redis.set("nrx:orders", state.orders.slice(0, 500));
  if (cleanPass && cleanPass !== prevPass && /^\d{5,}$|roblox\.com/i.test(cleanPass)) {
    const safeGp = cleanPass.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
    const passPrice = Math.ceil(Number(target.rbx || 0) / 0.7);
    await tg(token, "sendMessage", {
      chat_id: adminId,
      parse_mode: "HTML",
      text:
        `🎮 <b>Геймпасс к заказу #${target.id}</b>\n` +
        `Ник: <code>${target.nick}</code>\n` +
        `К выдаче: <b>${target.rbx} R$</b> (цена пасса: <b>${passPrice} R$</b>)\n` +
        `ID / ссылка: <code>${safeGp}</code>`,
    });
  }
  return res.status(200).json({ ok: true });
}

if (path === "/api/order" && req.method === "POST") {

     const { nick = "", rbx = 0, rub = "", rubNum = 0, mode = "instant" } = req.body || {};
  const orderMode = mode === "pass" ? "pass" : "instant";
    const cleanNick = String(nick).trim();
    const amount = Math.floor(Number(rbx) || 0);

    if (!cleanNick || amount < 65) {
      return res.status(400).json({ ok: false, error: "Некорректные данные" });
    }

    const state = await getState();
     const availStock = orderMode === "pass" ? state.passStock : state.stock;
  if (amount > availStock) {
    return res.status(400).json({ ok: false, error: `Недостаточно R$ в наличии (${availStock} R$)` });
    }

    const newSeq = state.seq + 1;
    const id = makeOrderId(newSeq);
        const newStock = availStock - amount;
    const order = {
         id,
      mode: orderMode,
  pass: String(req.body?.pass || "").trim(),
      nick: cleanNick,
      rbx: amount,
      rub: String(rub),
      rubNum: Number(rubNum) || 0,
      status: "pending",
      time: new Date().toLocaleString("ru-RU", { timeZone: "Asia/Yekaterinburg" }),
    };

    state.orders.unshift(order);
    await redis.set("nrx:seq", newSeq);
    await redis.set(orderMode === "pass" ? "nrx:passStock" : "nrx:stock", newStock);
    await redis.set("nrx:orders", state.orders.slice(0, 500));

    await tg(token, "sendMessage", {
      chat_id: adminId,
      parse_mode: "HTML",
      text:
        `🟣 <b>Новый заказ #${id}</b>\n\n` +
        `👤 Ник Roblox: <code>${cleanNick}</code>\n` +
        `💎 Сумма: <b>${amount.toLocaleString("ru-RU")} R$</b> (${rub})\n` +
               `💳 Способ: СБП • Трансфер: <b>${orderMode === "pass" ? "ОБЫЧНЫЙ" : "МОМЕНТАЛЬНЫЙ"}</b>\n` +
        `📦 Остаток после резерва: <b>${newStock.toLocaleString("ru-RU")} R$</b>`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Отдать R$", callback_data: `give:${id}` },
            { text: "❌ Отменить", callback_data: `cancel:${id}` },
          ],
        ],
      },
    });

    return res.status(200).json({ ok: true, order, stock: newStock });
  }

  // 4. Команды и кнопки в Telegram
  if (path === "/webhook" && req.method === "POST") {
    const update = req.body || {};

    if (update.message && update.message.text) {
      const chatId = String(update.message.chat.id);
      if (chatId !== adminId) return res.status(200).json({ ok: true });

      const text = update.message.text.trim();
      const state = await getState();

      if (text === "/start" || text === "/help") {
        await tg(token, "sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text:
            `🛠️ <b>Панель управления NEONROX</b>\n\n` +
            `• <code>/stock</code> — текущий остаток R$\n` +
                `• <code>/stock 5000</code> — изменить остаток в наличии\n` +
    `• <code>/pstock 5000</code> — склад Game Pass\n` +
    `• <code>/stats</code> — статистика продаж`,
  });
} else if (text.startsWith("/pstock")) {
  const parts = text.split(/\s+/);
  if (parts[1] !== undefined && !isNaN(Number(parts[1]))) {
    const val = Math.max(0, Math.floor(Number(parts[1])));
    await redis.set("nrx:passStock", val);
    await tg(token, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `Склад Game Pass обновлён: <b>${val.toLocaleString("ru-RU")} R$</b>`,
    });
  } else {
    await tg(token, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `Склад Game Pass: <b>${state.passStock.toLocaleString("ru-RU")} R$</b>\nЧтобы изменить: <code>/pstock 5000</code>`,
    });
  }
} else if (text.startsWith("/stock")) {

        const parts = text.split(/\s+/);
        if (parts[1] !== undefined && !isNaN(Number(parts[1]))) {
          const val = Math.max(0, Math.floor(Number(parts[1])));
          await redis.set("nrx:stock", val);
          await tg(token, "sendMessage", {
            chat_id: chatId,
            parse_mode: "HTML",
            text: `🟢 Остаток обновлён: <b>${val.toLocaleString("ru-RU")} R$</b>`,
          });
        } else {
          await tg(token, "sendMessage", {
            chat_id: chatId,
            parse_mode: "HTML",
            text: `📦 Сейчас в наличии: <b>${state.stock.toLocaleString("ru-RU")} R$</b>\nЧтобы изменить: <code>/stock 3000</code>`,
          });
        }
      } else if (text === "/stats") {
        const done = state.orders.filter((o) => o.status === "done");
        const pend = state.orders.filter((o) => o.status === "pending");
        const canc = state.orders.filter((o) => o.status === "cancelled");
        const sumRbx = done.reduce((s, o) => s + (Number(o.rbx) || 0), 0);
        const sumRub = done.reduce((s, o) => s + (Number(o.rubNum) || 0), 0);

        await tg(token, "sendMessage", {
          chat_id: chatId,
          parse_mode: "HTML",
          text:
            `📊 <b>Статистика продаж NEONROX</b>\n\n` +
            `✅ Выдано заказов: <b>${done.length}</b>\n` +
            `⏳ Ожидают выдачи: <b>${pend.length}</b>\n` +
            `❌ Отменено: <b>${canc.length}</b>\n\n` +
            `💎 Выдано всего: <b>${sumRbx.toLocaleString("ru-RU")} R$</b>\n` +
            `💰 Выручка: <b>${sumRub.toLocaleString("ru-RU")} ₽</b>\n` +
            `📦 В наличии сейчас: <b>${state.stock.toLocaleString("ru-RU")} R$</b>`,
        });
      }
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      if (String(cq.from.id) !== adminId) {
        await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "Нет доступа" });
        return res.status(200).json({ ok: true });
      }

      const [action, oid] = String(cq.data || "").split(":");
      const state = await getState();
      const idx = state.orders.findIndex((o) => String(o.id) === String(oid));

      if (idx === -1 || state.orders[idx].status !== "pending") {
        await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "Заказ уже обработан" });
        return res.status(200).json({ ok: true });
      }

      const order = state.orders[idx];
      if (action === "give") {
        order.status = "done";
        await redis.set("nrx:orders", state.orders);
        await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "✅ Выдано!" });
        await tg(token, "editMessageText", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          parse_mode: "HTML",
          text: `✅ <b>Заказ #${order.id} — ВЫДАН</b>\n\n👤 Ник: <code>${order.nick}</code>\n💎 Сумма: <b>${order.rbx.toLocaleString("ru-RU")} R$</b> (${order.rub})`,
        });
      } else if (action === "cancel") {
        order.status = "cancelled";
               const isPassOrder = order.mode === "pass";
        const stockKey = isPassOrder ? "nrx:passStock" : "nrx:stock";
        const restored = (isPassOrder ? state.passStock : state.stock) + Number(order.rbx || 0);
        await redis.set(stockKey, restored);
        await redis.set("nrx:orders", state.orders);
        await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "❌ Отменено, R$ возвращены" });
        await tg(token, "editMessageText", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          parse_mode: "HTML",
          text: `❌ <b>Заказ #${order.id} — ОТМЕНЁН</b>\n\n👤 Ник: <code>${order.nick}</code>\n↩️ Возвращено: <b>+${order.rbx.toLocaleString("ru-RU")} R$</b>\n📦 Остаток: <b>${restored.toLocaleString("ru-RU")} R$</b>`,
        });
      }
    }

    return res.status(200).json({ ok: true });
  }

  return res.status(200).send("NEONROX Bot Active");
}
