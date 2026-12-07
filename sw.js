// Service Worker для PWA приложения "Кербен"
// Обеспечивает кэширование, push-уведомления и автоматическое обновление

// ==================== FIREBASE MESSAGING (Push) ====================
importScripts('https://www.gstatic.com/firebasejs/9.22.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/9.22.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyBRQ6hH7kXq7ApJmqbvTG1EQsXwxWEnaGg",
  authDomain: "svoysayet.firebaseapp.com",
  projectId: "svoysayet",
  storageBucket: "svoysayet.firebasestorage.app",
  messagingSenderId: "450143000217",
  appId: "1:450143000217:web:7495cefaea0b94966e8a08",
  measurementId: "G-Y8VG9E29FY"
});

const messaging = firebase.messaging();

// Обработка push-уведомлений в ФОНЕ (сайт закрыт / свёрнут)
// Как WhatsApp — громко, с вибрацией, баннер сверху
messaging.onBackgroundMessage((payload) => {
  console.log('[SW] 🔔 Push в фоне:', payload);

  const data = payload.data || payload.notification || {};
  const title = data.title || 'Кербен';
  const body = data.body || 'Новое уведомление';

  const options = {
    body: body,
    icon: './icon-kerben.jpg',
    badge: './icon-kerben.jpg',
    // Сильная вибрация как у мессенджера
    vibrate: [300, 150, 300, 150, 300, 150, 300],
    tag: data.tag || 'kerben-notification',
    renotify: true,
    // НЕ исчезает автоматически — пользователь должен нажать
    requireInteraction: true,
    // Кнопки действий
    actions: [
      { action: 'open', title: '📖 Открыть' },
      { action: 'close', title: '✕ Закрыть' }
    ],
    // Звук (для поддерживающих браузеров)
    silent: false,
    data: {
      url: data.url || './index.html',
      type: data.type || 'general'
    }
  };

  return self.registration.showNotification(title, options);
});

// Клик по уведомлению — открыть сайт
self.addEventListener('notificationclick', (event) => {
  const action = event.action;
  
  // Если нажали "Закрыть" — просто закрываем
  if (action === 'close') {
    event.notification.close();
    return;
  }
  
  // Клик на уведомление или кнопку "Открыть"
  event.notification.close();
  
  // Определяем URL — для клиента всегда главная, для админа — admin-chat
  const notifType = event.notification.data?.type || 'general';
  const targetUrl = (notifType === 'admin_chat') ? './admin-chat.html' : './index.html';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Ищем уже открытую вкладку сайта
      for (const client of windowClients) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          // Просто фокусируем существующую вкладку — НЕ открываем чат автоматически
          return client.focus();
        }
      }
      // Если нет открытой — открываем главную
      return self.clients.openWindow(targetUrl);
    })
  );
});

// ==================== КЭШИРОВАНИЕ ====================

const CACHE_VERSION = 'kerben-v4.59.17-fast-start'; // Быстрый старт витрины, таймаут сети в SW
const CACHE_NAME = `kerben-cache-${CACHE_VERSION}`;
const FIREBASE_CACHE = 'firebase-sdk-cache';
const IMAGE_CACHE = 'kerben-images-v1'; // Отдельный кэш для изображений
const IMAGE_CACHE_LIMIT = 200; // Максимум 200 изображений в кэше
// Firebase SDK закреплён по версии в URL, фото не меняются по адресу —
// при обновлении сайта их не перекачиваем.
const PERSISTENT_CACHES = [FIREBASE_CACHE, IMAGE_CACHE];
const NETWORK_TIMEOUT_HTML_MS = 6000;
const NETWORK_TIMEOUT_ASSET_MS = 4000;

// Firebase SDK для кэширования
const FIREBASE_URLS = [
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-storage-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-messaging-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-app-check-compat.js',
  'https://www.gstatic.com/firebasejs/9.22.2/firebase-functions-compat.js',
  'https://cdn.jsdelivr.net/npm/sweetalert2@11'
];

// Файлы для кэширования
const STATIC_CACHE_URLS = [
  './index.html',
  './profile.html',
  './cart.html',
  './chat.html',
  './admin-chat.html',
  './admin-orders.html',
  './admin-products.html',
  './admin-profit.html',
  './admin-sellers.html',
  './admin-categories.html',
  './admin-agents.html',
  './admin-agents-data.html',
  './manifest.json',
  './css/styles.css',
  './js/filters.js',
  './js/advanced-search.js',
  './js/helpers.js',
  './js/box-units.js',
  './js/image-optimizer.js',
  './js/upload.js',
  './js/gallery.js',
  './js/favorites.js',
  './js/cart.js',
  './js/variants.js',
  './js/quantity.js',
  './js/orders.js',
  './js/app-check.js',
  './js/telegram-client.js',
  './js/customer-auth.js',
  './js/wm-reauth.js',
  './js/pending-orders.js',
  './js/persist-profile.js',
  './js/chat.js',
  './js/seller.js',
  './js/admin-chat.js',
  './js/order-tracking.js',
  './js/partners.js',
  './js/profit-report.js',
  './js/expenses.js',
  './js/agents.js',
  './js/bottom-nav.js',
  './js/push-notifications.js'
];

// Установка Service Worker
// ВАЖНО: self.skipWaiting() вызываем ПЕРВЫМ, ДО кэширования. Иначе если
// кэширование зависнет или упадёт, новый SW застрянет в waiting-стадии,
// и клиент не получит обновление (пока не закроет все вкладки). Порядок:
// skipWaiting → кэшируем в фоне. Даже если addAll упадёт — SW всё равно
// активируется, а fetch-обработчик спокойно поработает без пре-кэша.
self.addEventListener('install', (event) => {
  console.log('[SW] Установка Service Worker...');
  // Не ждём кэширования — сразу говорим «я готов заменить старый SW».
  self.skipWaiting();

  event.waitUntil(
    Promise.all([
      // Кэшируем локальные файлы
      caches.open(CACHE_NAME).then((cache) => {
        console.log('[SW] Кэширование файлов приложения');
        return cache.addAll([
          './index.html',
          './manifest.json',
          './css/styles.css',
          './js/bottom-nav.js',
          './js/advanced-search.js'
        ]);
      }),
      // Кэшируем Firebase SDK отдельно
      caches.open(FIREBASE_CACHE).then((cache) => {
        console.log('[SW] Кэширование Firebase SDK');
        return Promise.all(
          FIREBASE_URLS.map(url =>
            fetch(url).then(response => {
              if (response.ok) {
                return cache.put(url, response);
              }
            }).catch(err => console.log('[SW] Не удалось кэшировать:', url))
          )
        );
      })
    ])
    .then(() => { console.log('[SW] Пре-кэш готов'); })
    .catch((error) => { console.error('[SW] Ошибка при пре-кэшировании (не критично):', error); })
  );
});

// Message-listener — страховка. Клиент из sw-register.js шлёт
// { type: 'SKIP_WAITING' } или строку 'skipWaiting'. Если по какой-то
// причине skipWaiting в install не отработал (например, был thrown в
// waitUntil до вызова), клиент может форсировать активацию явно.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'skipWaiting' || (data && data.type === 'SKIP_WAITING')) {
    console.log('[SW] Получен SKIP_WAITING от клиента — активируемся');
    self.skipWaiting();
  }
});

// Активация Service Worker
// Клеймим клиентов ПЕРВЫМ (в параллель с чисткой старых кэшей), чтобы
// controllerchange у клиента фигурнул как можно раньше и он мог
// перезагрузиться. Чистка кэшей идёт в waitUntil — активация её ждёт,
// но клиенты уже под управлением нового SW.
self.addEventListener('activate', (event) => {
  console.log('[SW] Активация Service Worker...');

  event.waitUntil(
    Promise.all([
      // 1) Берём контроль над всеми вкладками СРАЗУ (не ждём чистки кэшей)
      self.clients.claim(),

      // 2) Чистка старых кэшей — параллельно
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            // HTML/JS кэш всегда сбрасываем при новой версии, иначе
            // телефонное приложение продолжает открывать старую прибыль.
            if (!PERSISTENT_CACHES.includes(cacheName)) {
              console.log('[SW] Удаление кэша:', cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      }),

      // 3) Navigation Preload выключаем: fetch-обработчик сам запрашивает
      //    HTML с cache: 'no-store', и неиспользованный preload только
      //    дублировал загрузку каждой страницы.
      (async () => {
        try {
          if (self.registration.navigationPreload) {
            await self.registration.navigationPreload.disable();
          }
        } catch (e) {}
      })()
    ]).then(() => { console.log('[SW] Service Worker активирован'); })
  );
});

// Обработка запросов
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  
  // Firebase SDK и CDN - Cache First (из кэша, потом сеть)
  if (url.origin.includes('gstatic.com') || url.origin.includes('jsdelivr.net') || url.origin.includes('cdnjs.cloudflare.com')) {
    event.respondWith(
      caches.match(event.request).then(cachedResponse => {
        if (cachedResponse) {
          return cachedResponse; // Моментально из кэша!
        }
        return fetch(event.request).then(response => {
          if (response.ok) {
            const responseClone = response.clone();
            caches.open(FIREBASE_CACHE).then(cache => {
              cache.put(event.request, responseClone);
            });
          }
          return response;
        });
      })
    );
    return;
  }
  
  // НОВОЕ: Кэширование изображений товаров (wsrv.nl, imgbb, cloudinary)
  if (url.origin.includes('wsrv.nl') || 
      url.origin.includes('i.ibb.co') || 
      url.origin.includes('images.weserv.nl') ||
      (url.origin.includes('cloudinary.com') && event.request.destination === 'image')) {
    event.respondWith(
      caches.open(IMAGE_CACHE).then(cache => {
        return cache.match(event.request).then(cachedResponse => {
          if (cachedResponse) {
            return cachedResponse; // Изображение из кэша — мгновенно!
          }
          return fetch(event.request).then(response => {
            if (response.ok) {
              cache.put(event.request, response.clone());
              // Ограничиваем размер кэша
              cache.keys().then(keys => {
                if (keys.length > IMAGE_CACHE_LIMIT) {
                  cache.delete(keys[0]); // Удаляем самое старое
                }
              });
            }
            return response;
          }).catch(() => {
            // Офлайн — показываем placeholder
            return new Response(
              '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect fill="#f0f0f0" width="200" height="200"/><text fill="#999" font-family="Arial" font-size="14" x="100" y="100" text-anchor="middle">📷</text></svg>',
              { headers: { 'Content-Type': 'image/svg+xml' } }
            );
          });
        });
      })
    );
    return;
  }
  
  // Firestore/Storage API - пропускаем без кэширования
  if (url.origin.includes('firebase') || 
      url.origin.includes('googleapis') ||
      url.origin.includes('telegram') ||
      url.origin.includes('cloudinary')) {
    return;
  }
  
  // Только для HTML, CSS, JS - остальное грузим напрямую
  if (!event.request.url.match(/\.(html|css|js)(\?.*)?$/)) {
    return; // Изображения и другие файлы загружаются напрямую (быстрее!)
  }
  
  // Убираем параметры версии (?v=XX) для единообразного кэширования
  const cleanUrl = event.request.url.replace(/\?.*$/, '');
  const cleanRequest = new Request(cleanUrl, { headers: event.request.headers });
  const isHtml = /\.html(\?|$)/.test(event.request.url);

  // HTML всегда с сети без HTTP-кэша — иначе PWA на телефоне
  // держит старый profile.html / agent-profit.html.
  const networkFetch = fetch(event.request, isHtml ? { cache: 'no-store' } : undefined)
    .then((response) => {
      if (response && response.status === 200) {
        const responseToCache = response.clone();
        // Кэшируем по чистому URL (без ?v=)
        caches.open(CACHE_NAME)
          .then((cache) => cache.put(cleanRequest, responseToCache))
          .catch(() => {});
      }
      return response;
    });
  // Свежая копия докачивается в кэш, даже если страница уже получила сохранённую.
  event.waitUntil(networkFetch.catch(() => {}));

  event.respondWith(
    caches.match(cleanRequest).catch(() => null).then((cachedResponse) => {
      if (!cachedResponse) return networkFetch.catch(() => offlineResponse());
      // На «плохом» мобильном интернете запрос не падает, а висит десятки
      // секунд, и страница остаётся белой. Если сохранённая копия есть —
      // отдаём её, когда сеть не успела ответить.
      return new Promise((resolve) => {
        let settled = false;
        const finish = (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(response);
        };
        const timer = setTimeout(() => finish(cachedResponse), isHtml ? NETWORK_TIMEOUT_HTML_MS : NETWORK_TIMEOUT_ASSET_MS);
        networkFetch.then(finish, () => finish(cachedResponse));
      });
    })
  );

  function offlineResponse() {
            // Если в кэше нет, показываем offline страницу для HTML
            const accept = event.request.headers.get('accept') || '';
            if (accept.includes('text/html')) {
              return new Response(
                `<!DOCTYPE html>
                <html lang="ru">
                <head>
                  <meta charset="UTF-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1.0">
                  <title>Кербен - Офлайн</title>
                  <style>
                    body {
                      font-family: Arial, sans-serif;
                      display: flex;
                      flex-direction: column;
                      align-items: center;
                      justify-content: center;
                      height: 100vh;
                      margin: 0;
                      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                      color: white;
                      text-align: center;
                      padding: 20px;
                    }
                    h1 { font-size: 2.5em; margin-bottom: 20px; }
                    p { font-size: 1.2em; margin-bottom: 30px; }
                    button {
                      background: white;
                      color: #667eea;
                      border: none;
                      padding: 15px 30px;
                      font-size: 1.1em;
                      border-radius: 30px;
                      cursor: pointer;
                      box-shadow: 0 4px 15px rgba(0,0,0,0.2);
                    }
                    button:hover { transform: scale(1.05); }
                  </style>
                </head>
                <body>
                  <h1>📱 Кербен</h1>
                  <p>⚠️ Нет подключения к интернету</p>
                  <p>Пожалуйста, проверьте соединение и попробуйте снова</p>
                  <button onclick="location.reload()">🔄 Обновить</button>
                </body>
                </html>`,
                { headers: { 'Content-Type': 'text/html' } }
              );
            }
            return Response.error();
  }
});

// Обработка сообщений от клиента
self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting' || (event.data && event.data.action === 'skipWaiting')) {
    self.skipWaiting();
  }
  // Принудительная очистка всех кэшей
  if (event.data === 'clearAllCaches' || (event.data && event.data.action === 'clearAllCaches')) {
    caches.keys().then(names => {
      return Promise.all(names.filter(name => !PERSISTENT_CACHES.includes(name)).map(name => caches.delete(name)));
    }).then(() => {
      console.log('[SW] Все кэши очищены');
    });
  }
});
