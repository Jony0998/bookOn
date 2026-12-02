/** Bot texts in the three shop languages. Values are plain text; callers escape for HTML. */
export type TgLang = "uz" | "ru" | "en";

export const tgLang = (code?: string): TgLang => (code?.startsWith("ru") ? "ru" : code?.startsWith("en") ? "en" : "uz");

const T = {
  welcome: {
    uz: "Assalomu alaykum! Bu BookOn kitob doʻkonining boti.\n\nKitob qidirish uchun nomini yoki muallifini yozing.\nBuyurtmalar va javoblar haqida xabar olish uchun saytda “Mening sahifam” → “Telegram’ni ulash” tugmasini bosing.",
    ru: "Здравствуйте! Это бот книжного магазина BookOn.\n\nЧтобы найти книгу, напишите название или автора.\nЧтобы получать уведомления о заказах и ответах, на сайте откройте «Моя страница» → «Подключить Telegram».",
    en: "Hello! This is the BookOn bookshop bot.\n\nType a title or an author to search.\nTo get order and reply notifications, open “My page” → “Connect Telegram” on the site.",
  },
  linked: {
    uz: "Hisobingiz ulandi: {nick}. Endi buyurtma holati va kutubxona javoblari shu yerga keladi.\n\n/orders — buyurtmalarim\n/stop — uzish",
    ru: "Аккаунт подключён: {nick}. Теперь статусы заказов и ответы библиотеки будут приходить сюда.\n\n/orders — мои заказы\n/stop — отключить",
    en: "Your account is connected: {nick}. Order updates and library replies will arrive here.\n\n/orders — my orders\n/stop — disconnect",
  },
  linkedLibrary: {
    uz: "Kutubxona hisobi ulandi: {nick}. Yangi buyurtmalar (tasdiqlash tugmasi bilan) va murojaatlar shu yerga keladi.",
    ru: "Аккаунт библиотеки подключён: {nick}. Новые заказы (с кнопкой подтверждения) и обращения будут приходить сюда.",
    en: "Library account connected: {nick}. New orders (with a confirm button) and questions will arrive here.",
  },
  badCode: {
    uz: "Havola eskirgan yoki notoʻgʻri. Saytda “Telegram’ni ulash” tugmasini qayta bosing.",
    ru: "Ссылка устарела или неверна. Нажмите «Подключить Telegram» на сайте ещё раз.",
    en: "This link is invalid or expired. Press “Connect Telegram” on the site again.",
  },
  stopped: { uz: "Telegram hisobingizdan uzildi. Xabarlar endi kelmaydi.", ru: "Telegram отключён от аккаунта. Уведомлений больше не будет.", en: "Telegram is disconnected. No more notifications." },
  notLinked: {
    uz: "Bu chat hech qaysi hisobga ulanmagan. Saytda “Mening sahifam” → “Telegram’ni ulash”.",
    ru: "Этот чат не подключён к аккаунту. На сайте: «Моя страница» → «Подключить Telegram».",
    en: "This chat isn't connected to an account. On the site: “My page” → “Connect Telegram”.",
  },
  noOrders: { uz: "Hozircha buyurtma yoʻq.", ru: "Заказов пока нет.", en: "No orders yet." },
  ordersTitle: { uz: "Soʻnggi buyurtmalaringiz:", ru: "Ваши последние заказы:", en: "Your latest orders:" },
  searchNone: { uz: "“{q}” boʻyicha kitob topilmadi.", ru: "По запросу «{q}» книг не найдено.", en: "No books found for “{q}”." },
  searchTitle: { uz: "“{q}” boʻyicha:", ru: "По запросу «{q}»:", en: "Results for “{q}”:" },
  searchShort: { uz: "Kamida 2 ta harf yozing.", ru: "Напишите хотя бы 2 буквы.", en: "Type at least 2 letters." },
  help: {
    uz: "Kitob nomi yoki muallifini yozing — qidiraman.\n/orders — buyurtmalarim\n/stop — hisobdan uzish",
    ru: "Напишите название или автора — найду.\n/orders — мои заказы\n/stop — отключить аккаунт",
    en: "Type a title or an author to search.\n/orders — my orders\n/stop — disconnect",
  },
  orderStatus: {
    uz: "📦 Buyurtma {no}: {status}",
    ru: "📦 Заказ {no}: {status}",
    en: "📦 Order {no}: {status}",
  },
  reply: { uz: "💬 Kutubxona javob berdi:", ru: "💬 Библиотека ответила:", en: "💬 The library replied:" },
  openReply: { uz: "Yozishmani ochish", ru: "Открыть переписку", en: "Open the conversation" },
  openOrders: { uz: "Buyurtmalarim", ru: "Мои заказы", en: "My orders" },
} as const;

export const STATUS: Record<string, Record<TgLang, string>> = {
  PAUSE: { uz: "tasdiq kutilmoqda", ru: "ждёт подтверждения", en: "waiting for confirmation" },
  PROCESS: { uz: "tasdiqlandi va yoʻlga chiqdi", ru: "подтверждён и в пути", en: "confirmed and on the way" },
  FINISH: { uz: "yetkazildi", ru: "доставлен", en: "delivered" },
  DELETE: { uz: "bekor qilindi", ru: "отменён", en: "cancelled" },
};

export const t = (key: keyof typeof T, lang: TgLang, vars: Record<string, string | number> = {}) =>
  Object.entries(vars).reduce<string>((s, [k, v]) => s.split(`{${k}}`).join(String(v)), T[key][lang]);

export const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
