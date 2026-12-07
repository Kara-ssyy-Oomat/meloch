// ===================================================================
// КЕРБЕН B2B Market — Product Loader (загрузка, кэш, upload)
// ===================================================================

// ОПТИМИЗАЦИЯ COSTS: Кэш для товаров.
// Старые значения (RAM 2 мин, LS 10 мин) приводили к МАССОВЫМ повторным
// чтениям всех 5000 товаров каждые 10 минут у каждого посетителя —
// главная причина 48M Read Ops в сутки.
// Теперь RAM-кэш 30 минут, localStorage 1 час, и пока кэш моложе
// `FRESH_DURATION` (15 минут) — мы вообще НЕ дергаем Firestore в фоне.
let productsCache = [];
let productsCacheTime = 0;
const CACHE_DURATION = 1800000;      // 30 минут — пока в RAM, второй раз не читаем
const LS_CACHE_DURATION = 3600000;   // 60 минут — мгновенный показ из localStorage
const FRESH_DURATION = 900000;       // 15 минут — пока кэш свежий, в Firestore не лезем вообще
// ВАЖНО: используем ОРИГИНАЛЬНЫЕ ключи кэша.
// Раньше был v2-bump, но из-за этого после обновления кода у пользователей
// кэш становился «пустым», и если Firebase в этот момент возвращал
// permission-denied (auth не успел подняться) — на сайте вообще ничего
// не показывалось. Стабильная сортировка _stableProductOrderCompare
// применяется при ЧТЕНИИ из кэша, поэтому старый «кривой» порядок
// автоматически чинится при загрузке — bump-key не нужен.
const LS_PRODUCTS_KEY = 'cachedProducts';
const LS_PRODUCTS_TIME_KEY = 'cachedProductsTime';

// МИГРАЦИЯ из v2-ключей обратно (для тех, кто получил v2-версию кода).
// Если v2-ключи есть, а оригинальных нет — переносим v2 → оригинал.
// Если оба есть — выбираем самый свежий по timestamp.
try {
  var _v2Raw = localStorage.getItem('cachedProducts_v2');
  var _v2Time = parseInt(localStorage.getItem('cachedProductsTime_v2') || '0');
  if (_v2Raw && _v2Raw.length > 2) {
    var _origTime = parseInt(localStorage.getItem('cachedProductsTime') || '0');
    if (_v2Time >= _origTime) {
      localStorage.setItem('cachedProducts', _v2Raw);
      localStorage.setItem('cachedProductsTime', String(_v2Time));
      console.log('[Products] миграция кэша v2 → original (', _v2Raw.length, 'байт)');
    }
  }
  localStorage.removeItem('cachedProducts_v2');
  localStorage.removeItem('cachedProductsTime_v2');
} catch (e) {}

// Флаг: склады приостановлены (все товары без лимита)
let warehousePaused = false;
const LS_WH_PAUSED_KEY = 'warehousePaused';

// Индивидуально приостановленные склады
let pausedWarehouseIds = new Set();
const LS_PAUSED_WH_IDS_KEY = 'pausedWarehouseIds';

// Флаг: скрывать товары «нет в наличии» от клиентов (админ управляет
// через admin-warehouse.html). При true — товары с getEffectiveStock() === 0
// вообще не появляются на витрине. При false — показываются с бейджем
// «нет в наличии» (нельзя добавить в корзину). Безлимитные и с остатком
// >0 не зависят от этого флага. Дефолт: false — обратная совместимость.
let hideOutOfStockForClients = false;
const LS_HIDE_OOS_KEY = 'hideOutOfStockForClients';

// ID главного склада. Он нужен ДО первой отрисовки: пока его нет,
// _sellableQtyFromWarehouseStock складывает все склады вместо того, чтобы
// взять только главный, и витрина показывает завышенный остаток. Поэтому
// держим его в localStorage — в том же ключе, что и cart.html, чтобы
// витрина и корзина считали остаток от одного и того же склада.
let primaryWarehouseId = '';
const LS_WH_SETTINGS_KEY = 'cartWhSettings';

// Минимальная сумма заказа
let minOrderAmount = 0;
let minOrderEnabled = false;
const LS_MIN_ORDER_KEY = 'minOrderSettings';

// Загрузка флага паузы складов (кэшируется в localStorage для мгновенного чтения)
function loadWarehousePausedFromLS() {
  try { warehousePaused = localStorage.getItem(LS_WH_PAUSED_KEY) === '1'; } catch(e) {}
  try {
    const wh = JSON.parse(localStorage.getItem(LS_WH_SETTINGS_KEY) || 'null');
    primaryWarehouseId = (wh && wh.primaryWarehouseId) || '';
  } catch(e) { primaryWarehouseId = ''; }
  try {
    const raw = localStorage.getItem(LS_PAUSED_WH_IDS_KEY);
    pausedWarehouseIds = raw ? new Set(JSON.parse(raw)) : new Set();
  } catch(e) { pausedWarehouseIds = new Set(); }
  try { hideOutOfStockForClients = localStorage.getItem(LS_HIDE_OOS_KEY) === '1'; } catch(e) {}
  try {
    const cached = JSON.parse(localStorage.getItem(LS_MIN_ORDER_KEY) || '{}');
    minOrderAmount = cached.amount || 0;
    minOrderEnabled = cached.enabled === true;
  } catch(e) {}
}
// Возвращает true, если настройки склада реально прочитались с сервера.
// Это важно знать вызывающему: без primaryWarehouseId остаток считается
// суммой всех складов вместо главного, и такую загрузку надо повторить.
async function loadWarehousePausedFlag() {
  let settingsRead = false;
  try {
    const doc = await db.collection('settings').doc('warehouse').get();
    const data = doc.exists ? doc.data() : {};
    warehousePaused = data.paused === true;
    // Присваиваем всегда, в том числе пустую строку: админ может снять
    // отметку «главный» (admin-warehouse.html пишет туда ''), и тогда
    // остаток снова считается суммой активных складов. Раньше условие
    // `if (data.primaryWarehouseId)` оставляло у клиентов прежний склад.
    primaryWarehouseId = String(data.primaryWarehouseId || '');
    // НОВОЕ: скрывать oos от клиентов
    hideOutOfStockForClients = data.hideOutOfStockForClients === true;
    try { localStorage.setItem(LS_WH_PAUSED_KEY, warehousePaused ? '1' : '0'); } catch(e) {}
    try { localStorage.setItem(LS_HIDE_OOS_KEY, hideOutOfStockForClients ? '1' : '0'); } catch(e) {}
    try {
      localStorage.setItem(LS_WH_SETTINGS_KEY, JSON.stringify({
        primaryWarehouseId: primaryWarehouseId, paused: warehousePaused
      }));
    } catch(e) {}
    settingsRead = true;
  } catch(e) { /* при ошибке сети оставляем значение из localStorage */ }
  // Загружаем индивидуально приостановленные склады
  try {
    const whSnap = await db.collection('warehouses').where('paused', '==', true).get();
    pausedWarehouseIds = new Set();
    whSnap.forEach(d => pausedWarehouseIds.add(d.id));
    try { localStorage.setItem(LS_PAUSED_WH_IDS_KEY, JSON.stringify([...pausedWarehouseIds])); } catch(e) {}
  } catch(e) {
    // Список не доехал — оставляем тот, что подняли из localStorage.
    // Обнуление здесь делало приостановленные склады «активными», и их
    // остаток попадал в доступное количество.
    settingsRead = false;
  }
  // Загружаем минимальную сумму заказа
  try {
    const moDoc = await db.collection('settings').doc('minOrder').get();
    if (moDoc.exists) {
      const moData = moDoc.data();
      minOrderAmount = moData.amount || 0;
      minOrderEnabled = moData.enabled === true;
      console.log('[MinOrder] Загружено из Firebase:', { amount: minOrderAmount, enabled: minOrderEnabled });
    } else {
      minOrderAmount = 0;
      minOrderEnabled = false;
      console.log('[MinOrder] Документ не найден в Firebase — ограничение выключено');
    }
    try { localStorage.setItem(LS_MIN_ORDER_KEY, JSON.stringify({ amount: minOrderAmount, enabled: minOrderEnabled })); } catch(e) {}
  } catch(e) {
    // При ошибке сети — загружаем из localStorage
    try {
      const cached = JSON.parse(localStorage.getItem(LS_MIN_ORDER_KEY) || '{}');
      minOrderAmount = cached.amount || 0;
      minOrderEnabled = cached.enabled === true;
    } catch(e2) {}
  }
  return settingsRead;
}

// Слепок всех настроек, от которых зависит показанный остаток: главный
// склад, общая пауза, список приостановленных складов и скрытие «нет в
// наличии». Настройки приходят с сервера позже первой отрисовки, поэтому
// сравниваем слепок до и после — и перерисовываем, если остатки на
// карточках стали бы другими. Раньше проверяли только флаг паузы, и
// подъехавший позже главный склад на витрину уже не попадал.
function _warehouseSettingsSignature() {
  const paused = [...pausedWarehouseIds].sort().join(',');
  return [
    primaryWarehouseId,
    warehousePaused ? '1' : '0',
    hideOutOfStockForClients ? '1' : '0',
    paused
  ].join('|');
}

// Отпечаток того, что СЕЙЧАС нарисовано на витрине. Нужен, чтобы после
// ответа сервера понять, изменилось ли хоть что-то видимое.
//
// Раньше здесь сравнивалось только количество товаров — и сравнивалось
// с уже перезаписанным массивом, то есть всегда само с собой. Из-за этого
// витрина, нарисованная из кэша, не перерисовывалась НИКОГДА: свежие
// данные с сервера молча ложились в память, а покупатель до конца визита
// смотрел на старые остатки.
//
// Считаем числовым хэшем, а не строкой: при 5000 товаров склейка строки
// съела бы несколько мегабайт на ровном месте.
function _productsRenderHash(list) {
  if (!Array.isArray(list)) return '0';
  let h = 5381;
  const mix = function (value) {
    const s = (value === undefined || value === null) ? '' : String(value);
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    h = (h ^ 0x9e3779b9) | 0;
  };
  for (let i = 0; i < list.length; i++) {
    const p = list[i] || {};
    mix(p.id); mix(p.title); mix(p.price); mix(p.optPrice); mix(p.oldPrice);
    mix(p.stock); mix(p.minQty); mix(p.blocked ? 1 : 0); mix(p.image);
    const ws = p.warehouseStock;
    if (ws && typeof ws === 'object') {
      const keys = Object.keys(ws).sort();
      for (let k = 0; k < keys.length; k++) { mix(keys[k]); mix(ws[keys[k]]); }
    }
  }
  return list.length + ':' + h;
}

// Стабильная функция сравнения товаров по позиции.
// Гарантирует, что один и тот же набор товаров ВСЕГДА получит одну и ту же
// последовательность независимо от:
//  - наличия/отсутствия поля order у отдельных товаров,
//  - совпадения значений order у нескольких товаров,
//  - локали браузера/устройства (Safari/Chrome/iOS/Android).
function _stableProductOrderCompare(a, b) {
  // 1) Основной ключ — числовой order. Отсутствует/не число → в самый конец.
  var ao = (typeof a.order === 'number' && isFinite(a.order))
    ? a.order : Number.MAX_SAFE_INTEGER;
  var bo = (typeof b.order === 'number' && isFinite(b.order))
    ? b.order : Number.MAX_SAFE_INTEGER;
  if (ao !== bo) return ao - bo;
  // 2) При совпадении order — стабильный тай-брейк по времени создания.
  var ac = (typeof a.createdAt === 'number') ? a.createdAt : 0;
  var bc = (typeof b.createdAt === 'number') ? b.createdAt : 0;
  if (ac !== bc) return ac - bc;
  // 3) Финальный тай-брейк по id — никогда не равны → порядок строго детерминированный.
  var aid = a.id || '';
  var bid = b.id || '';
  if (aid < bid) return -1;
  if (aid > bid) return 1;
  return 0;
}

// Остаток, который можно ПРОДАТЬ с учётом изоляции складов.
// Склады не смешиваются:
//   • главный активен → берём ТОЛЬКО его количество;
//   • главный на паузе → сумма только остальных активных складов;
//   • склад на паузе никогда не делает товар «безлимитным».
function _sellableQtyFromWarehouseStock(ws) {
  if (!ws || typeof ws !== 'object') return 0;
  const paused = (typeof pausedWarehouseIds !== 'undefined' && pausedWarehouseIds)
    ? pausedWarehouseIds : new Set();
  const primary = (typeof primaryWarehouseId !== 'undefined') ? primaryWarehouseId : '';
  const isActive = function (id) { return id && !(paused.has && paused.has(id)); };
  if (primary && isActive(primary)) {
    return Math.max(0, Math.floor(Number(ws[primary]) || 0));
  }
  let sum = 0;
  Object.keys(ws).forEach(function (id) {
    if (isActive(id)) sum += Math.max(0, Math.floor(Number(ws[id]) || 0));
  });
  return sum;
}

// Эффективный остаток товара.
// null = безлимит (только если ВСЯ система склада на паузе).
// число = сколько можно заказать сейчас.
function getEffectiveStock(product) {
  if (!product) return null;
  // Кнопка «Пауза» на всю систему складов → товары без лимита.
  if (typeof warehousePaused !== 'undefined' && warehousePaused) return null;

  const ws = product.warehouseStock;
  const hasWarehouseSetup = ws && typeof ws === 'object' && Object.keys(ws).length > 0;
  if (hasWarehouseSetup) {
    return _sellableQtyFromWarehouseStock(ws);
  }

  if (typeof product.stock !== 'number' || !isFinite(product.stock)) return 0;
  return Math.max(0, Math.floor(product.stock));
}

// Минимальная партия с учётом остатка.
// Если на складе меньше минимума (мин. 5, осталось 2) — продаём остаток целиком,
// иначе товар было бы невозможно купить.
function getMinPurchaseQty(product, stock) {
  if (!product) return 1;
  const minQty = (typeof product.minQty === 'number' && product.minQty > 1) ? Math.floor(product.minQty) : 1;
  const s = (stock === undefined) ? getEffectiveStock(product) : stock;
  if (s !== null && s > 0 && s < minQty) return s;
  return minQty;
}

// true, когда покупка возможна только целым остатком (остаток меньше минимума)
function isRemainderOnly(product, stock) {
  if (!product) return false;
  const minQty = (typeof product.minQty === 'number' && product.minQty > 1) ? Math.floor(product.minQty) : 1;
  if (minQty <= 1) return false;
  const s = (stock === undefined) ? getEffectiveStock(product) : stock;
  return s !== null && s > 0 && s < minQty;
}

// Скрытие splash-экрана (вызывается при первом показе товаров)
function hideSplashScreen() {
  var splash = document.getElementById('splashScreen');
  if (splash && !splash.classList.contains('splash-hide')) {
    splash.classList.add('splash-hide');
    // Восстанавливаем белый фон и theme-color после splash
    document.documentElement.style.background = '#fff';
    document.body.style.background = '#fff';
    var tc = document.querySelector('meta[name=\"theme-color\"]');
    if (tc) tc.setAttribute('content', '#4CAF50');
    setTimeout(function() { splash.remove(); }, 350);
  }
}

// ========================================================================
// РЕАЛ-ТАЙМ ИНВАЛИДАЦИЯ КЭША ТОВАРОВ (settings/productsRevision)
// ========================================================================
// Управляющий складом (warehouse-manager.html) после кнопки «Сохранить
// остатки» пишет в settings/productsRevision новое updatedAt. Мы слушаем
// этот документ через onSnapshot — как только он поменялся, значит на
// складе только что что-то поправили. В этом случае сбрасываем кэш
// товаров и подтягиваем свежие данные из Firestore.
//
// Стоимость: 1 read на первую подписку + 1 read на каждое реальное
// изменение (обычно 5-20 раз в сутки суммарно у всех управляющих).
// В обычные дни без изменений на складе — 0 дополнительных reads
// в час/сутки/минуту. То есть кэш инвалидируется ТОЛЬКО когда есть
// реальные изменения, а не «сам по себе».
// ========================================================================
let _productsRevisionUnsub = null;
let _productsRevisionInitial = true;
const LS_REVISION_SEEN_KEY = 'productsRevisionSeen';

// Ревизия, которую объявила эта же вкладка: здесь данные уже свежие, второй
// раз всю коллекцию перечитывать не нужно. Метка живёт только в памяти,
// поэтому остальные вкладки и устройства обновятся как обычно.
let _ownRevisionTs = 0;

// Раньше ревизию объявлял только управляющий складом. Из-за этого правка
// товара в редакторе доходила лишь до того устройства, где её сделали:
// на других «свежий» кэш жил до 15 минут и показывал старую цену. Хуже
// того, редактор на таком устройстве открывался со старыми значениями и
// сохранение возвращало их на сервер.
function bumpProductsRevision(info) {
  if (typeof db === 'undefined' || !db) return Promise.resolve(false);
  const ts = Date.now();
  _ownRevisionTs = ts;
  const ids = (info && Array.isArray(info.ids)) ? info.ids.filter(Boolean).slice(0, 20) : [];
  try {
    return db.collection('settings').doc('productsRevision').set({
      updatedAt: ts,
      by: (info && info.by) || 'редактор товаров',
      changedCount: (info && info.changedCount) || ids.length || 1,
      // Перечисляем изменённые товары: остальные клиенты дочитают только их
      // (1-2 read), вместо перечитывания всей коллекции у каждого.
      changedIds: ids
    }, { merge: true }).then(function () { return true; }, function (e) {
      console.warn('[Products] не удалось объявить обновление товаров ' +
        '(другие устройства обновятся через 15 мин):', e && (e.code || e.message));
      return false;
    });
  } catch (e) {
    return Promise.resolve(false);
  }
}

// Дочитываем только изменённые товары. Полная перезагрузка коллекции у всех
// клиентов на каждую правку одного товара стоила бы тысячи Read Ops.
async function _refreshProductsByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  if (!Array.isArray(products) || products.length === 0) return false;
  try {
    const snaps = await Promise.all(ids.map(function (id) {
      return db.collection('products').doc(id).get();
    }));
    let changed = 0;
    snaps.forEach(function (snap) {
      if (!snap) return;
      const idx = products.findIndex(function (p) { return p.id === snap.id; });
      if (!snap.exists) {
        if (idx !== -1) { products.splice(idx, 1); changed++; }
        return;
      }
      const fresh = Object.assign({ id: snap.id }, snap.data());
      if (idx === -1) products.push(fresh);
      else products[idx] = fresh;
      changed++;
    });
    if (changed === 0) return false;

    applyRecentLocalEdits(products);
    products.sort(_stableProductOrderCompare);
    productsCache = [...products];
    // Возраст кэша НЕ обновляем: остальные товары мы не перечитывали, и
    // обычная 15-минутная проверка свежести должна сработать вовремя.
    persistProductsToLocalCache(products, { keepAge: true });
    if (typeof renderProducts === 'function') renderProducts();
    console.log('[Products] точечно обновлено товаров: ' + changed);
    return true;
  } catch (e) {
    console.warn('[Products] точечное обновление не удалось:', e && (e.code || e.message));
    return false;
  }
}

function _invalidateProductsCacheAndReload() {
  productsCache = [];
  productsCacheTime = 0;
  try {
    localStorage.removeItem(LS_PRODUCTS_KEY);
    localStorage.removeItem(LS_PRODUCTS_TIME_KEY);
  } catch (_) {}
  loadProducts({ force: true });
}

// Точечно, если известны id; иначе — полная перезагрузка.
function _applyProductsRevision(data) {
  const ids = (data && Array.isArray(data.changedIds)) ? data.changedIds.filter(Boolean) : [];
  if (ids.length > 0 && ids.length <= 20) {
    _refreshProductsByIds(ids).then(function (ok) {
      if (!ok) _invalidateProductsCacheAndReload();
    });
    return;
  }
  _invalidateProductsCacheAndReload();
}

function startProductsRevisionListener() {
  if (_productsRevisionUnsub) return; // уже подписаны
  if (typeof db === 'undefined' || !db) return;
  try {
    _productsRevisionUnsub = db.collection('settings').doc('productsRevision')
      .onSnapshot(function (doc) {
        if (!doc || !doc.exists) { _productsRevisionInitial = false; return; }
        const data = doc.data() || {};
        const newTs = Number(data.updatedAt) || 0;
        if (!newTs) { _productsRevisionInitial = false; return; }

        // Правку сделали в этой вкладке — витрина и кэш уже обновлены.
        if (newTs === _ownRevisionTs) { _productsRevisionInitial = false; return; }

        let lastSeen = 0;
        try { lastSeen = parseInt(localStorage.getItem(LS_REVISION_SEEN_KEY) || '0'); } catch (_) {}

        // Первый snapshot после подписки: только фиксируем текущее значение,
        // не перезагружаем товары (у нас уже могли быть свежие после этого ts).
        if (_productsRevisionInitial) {
          _productsRevisionInitial = false;
          if (newTs > lastSeen) {
            try { localStorage.setItem(LS_REVISION_SEEN_KEY, String(newTs)); } catch (_) {}
            // Если данные в LS-кэше старее последнего изменения — сбрасываем,
            // чтобы следующий loadProducts() пошёл в Firestore.
            let lsTime = 0;
            try { lsTime = parseInt(localStorage.getItem(LS_PRODUCTS_TIME_KEY) || '0'); } catch (_) {}
            if (lsTime > 0 && lsTime < newTs) {
              console.log('[Products] кэш старее последнего изменения товаров — обновляю');
              _applyProductsRevision(data);
            }
          }
          return;
        }

        // Последующие обновления: reload только если это новее того,
        // что мы уже видели (защита от повторных срабатываний из кэша SDK).
        if (newTs <= lastSeen) return;
        try { localStorage.setItem(LS_REVISION_SEEN_KEY, String(newTs)); } catch (_) {}

        console.log('[Products] товары изменены (' + (data.by || 'кем-то') +
          ', товаров: ' + (data.changedCount || '?') + ') — обновляю');

        _applyProductsRevision(data);
      }, function (err) {
        // Не падаем, просто логируем — кэш сработает по обычному 15-мин таймеру
        console.warn('[Products] revision listener error:', err && (err.code || err.message));
      });
  } catch (e) {
    console.warn('[Products] revision listener setup failed:', e && e.message);
  }
}

// js/firestore-guard.js поднимает новый клиент Firestore взамен упавшего.
// Старая подписка умерла вместе с прошлым экземпляром SDK, поэтому
// подписываемся заново, а если витрина осталась пустой — дотягиваем товары.
window.addEventListener('kerben-firestore-rebuilt', function () {
  _productsRevisionUnsub = null;
  _productsRevisionInitial = true;
  startProductsRevisionListener();
  // Если загрузка уже идёт, она сама повторит запрос на новом клиенте —
  // второй параллельный запуск стоил бы лишних 5000 чтений.
  if (_loadProductsInFlight) return;
  if (!Array.isArray(products) || products.length === 0) {
    loadProducts({ force: true });
  }
});

// Параллельные вызовы loadProducts() дедуплицируются. Раньше app-init,
// revision-listener и product-editor могли запустить по своему запросу на
// 5000 документов одновременно: лишние Read Ops плюс гонка, из-за которой
// более медленный ответ перетирал `products` уже отрисованной витрины.
let _loadProductsInFlight = null;

// `force`-загрузка стартует, не дожидаясь предыдущей (та может висеть до
// таймаута). Значит два запроса могут вернуться в любом порядке, поэтому
// каждый помечаем номером и применяем только если он не старше уже
// применённого — иначе медленный старый ответ перетёр бы свежие данные.
let _loadSeq = 0;
let _loadAppliedSeq = 0;

// Жёсткий таймаут на запрос товаров. Без него зависший .get() (Firestore
// ушёл в offline, гонка с enablePersistence, развалившаяся очередь SDK)
// оставлял витрину пустой навсегда: splash скрывался по 4-секундному
// таймеру, а сетка так и не заполнялась.
//
// Укорачивать его нельзя: 5000 товаров на медленном 3G честно едут дольше
// десяти секунд, и преждевременный повтор означал бы второй платный запрос
// на всю коллекцию. Сломанный клиент мы и так узнаём мгновенно — он падает
// синхронно, не дожидаясь таймаута (см. _clientLooksDead).
const PRODUCTS_GET_TIMEOUT_MS = 15000;

// Сколько раз пользователю разрешено перезапустить загрузку кнопкой
// «Повторить», прежде чем мы просто попросим обновить страницу.
const _STALLED_MANUAL_RETRY_LIMIT = 3;
let _stalledManualRetries = 0;

// Промис Firestore может не завершиться НИКОГДА: после падения SDK его
// очередь отдаёт вечно-pending промис вместо результата. Поэтому всё, чего
// мы ждём по пути к отрисовке витрины, ограничиваем по времени.
// Принимает функцию, а не готовый промис: запрос может бросить и синхронно.
function _withDeadline(start, ms, code) {
  let source;
  try {
    source = Promise.resolve(start());
  } catch (e) {
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error('Firestore не ответил за ' + ms + ' мс');
      err.code = code || 'deadline-exceeded';
      reject(err);
    }, ms);
    source.then(
      (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); }
    );
  });
}

function _getProductsSnapshotWithTimeout() {
  return _withDeadline(
    () => db.collection('products').limit(5000).get(),
    PRODUCTS_GET_TIMEOUT_MS
  );
}

// Сторож уже видел падение клиента — значит запрос гарантированно не дойдёт.
function _clientLooksDead() {
  const guard = window.KerbenFirestoreGuard;
  return !!(guard && guard.isBroken());
}

// Подготовка к повторной попытке.
// enableNetwork() чинит только «уснувшую» сеть. Если очередь внутри SDK
// развалилась («INTERNAL ASSERTION FAILED»), он не поможет — больше того,
// сам повиснет навсегда и остановит цикл повторов. Поэтому сначала даём
// сторожу поднять новый клиент, и только потом трогаем сеть, с таймаутом.
async function _reviveFirestore(error) {
  const guard = window.KerbenFirestoreGuard;
  if (guard) {
    try { if (error) guard.reportCrash(error); } catch (_) {}
    try { await guard.ensureUsable(); } catch (_) {}
  }
  try { await _withDeadline(() => db.enableNetwork(), 3000); } catch (_) {}
}

// Загрузка товаров с мгновенным отображением из localStorage.
// `{ force: true }` — для вызовов, которые только что инвалидировали кэш
// (revision listener, редактор товаров). Им нельзя отдать промис уже идущей
// загрузки: она могла успеть прочитать ещё старый кэш и выйти по нему.
// Такая загрузка встаёт в очередь за текущей.
function loadProducts(opts) {
  const force = !!(opts && opts.force);
  const previous = _loadProductsInFlight;
  if (previous && !force) return previous;

  // force: не ждём зависший предыдущий .get() — иначе восстановление
  // витрины после профиля стояло бы до 15 секунд таймаута.
  const start = (previous && !force)
    ? previous.catch(() => {})
    : Promise.resolve();
  const chain = start.then(() => _loadProductsCore());

  _loadProductsInFlight = chain;
  chain.catch(() => {}).then(() => {
    if (_loadProductsInFlight === chain) _loadProductsInFlight = null;
  });
  return chain;
}

// Единственное место, где товары пишутся в localStorage. Раньше свой,
// более короткий список полей был ещё и в product-editor.js: после
// сохранения товара из кэша исчезали roundQty, costPrice, variants и др.,
// и следующее открытие редактора показывало эти поля пустыми — а сохранение
// записывало пустые значения на сервер уже по-настоящему.
// `options.keepAge` — не двигать отметку времени кэша. Нужно при точечном
// обновлении одного товара: остальные не перечитывались, и продлевать им
// «свежесть» нельзя, иначе списания остатков заказами всплывут позже.
function persistProductsToLocalCache(list, options) {
  const src = Array.isArray(list) ? list : products;
  if (!Array.isArray(src) || src.length === 0) return;
  try {
    const lightProducts = src.map(p => ({
      id: p.id, title: p.title, price: p.price, image: p.image,
      category: p.category, stock: p.stock, order: p.order,
      optPrice: p.optPrice, optQty: p.optQty, oldPrice: p.oldPrice,
      isPack: p.isPack, packQty: p.packQty, showPackInfo: p.showPackInfo,
      blocked: p.blocked, minQty: p.minQty, sellerId: p.sellerId,
      createdAt: p.createdAt, description: p.description,
      extraImages: p.extraImages, useQtyButtons: p.useQtyButtons,
      unitsPerBox: p.unitsPerBox, showPricePerUnit: p.showPricePerUnit,
      warehouseStock: p.warehouseStock || null,
      // Админ-поля: без них при рендере из localStorage-кэша админ видел
      // карточки без цены закупки, веса и пр. Раньше эта проблема пряталась
      // тем, что кэш быстро протухал и каждый визит лез в Firestore — но
      // это сжигало миллионы reads. Теперь кэш живёт 15 минут «свежим»,
      // поэтому админ-поля обязаны переживать localStorage-сериализацию.
      costPrice: p.costPrice,
      costLayers: p.costLayers || null,
      saleHolds: p.saleHolds || null,
      packsPerBox: p.packsPerBox,
      roundQty: p.roundQty,
      sellerName: p.sellerName,
      weight: p.weight,
      variants: p.variants,
      subcategory: p.subcategory,
      priceWholesale: p.priceWholesale
    }));
    localStorage.setItem(LS_PRODUCTS_KEY, JSON.stringify(lightProducts));
    if (!(options && options.keepAge)) {
      localStorage.setItem(LS_PRODUCTS_TIME_KEY, String(Date.now()));
    }
  } catch (e) { /* если превышен лимит localStorage — не критично */ }
}

// Свежие правки админа храним отдельно. Запрос к Firestore, вылетевший ДО
// сохранения, возвращается уже со старыми данными и целиком заменяет массив
// products — только что введённое название/цена пропадали с экрана (на
// сервере правка есть) и попадали в кэш в старом виде. Поэтому поверх любых
// данных с сервера в течение двух минут возвращаем свои изменения.
const LOCAL_EDIT_TTL_MS = 120000;
const _recentLocalEdits = Object.create(null);

function registerLocalProductEdit(productId, fields) {
  if (!productId || !fields) return;
  _recentLocalEdits[productId] = { at: Date.now(), fields: Object.assign({}, fields) };
}

function applyRecentLocalEdits(list) {
  if (!Array.isArray(list)) return list;
  const now = Date.now();
  const ids = Object.keys(_recentLocalEdits);
  if (ids.length === 0) return list;

  ids.forEach(function (id) {
    if (now - _recentLocalEdits[id].at > LOCAL_EDIT_TTL_MS) delete _recentLocalEdits[id];
  });

  list.forEach(function (p) {
    const entry = p && _recentLocalEdits[p.id];
    if (!entry) return;
    Object.keys(entry.fields).forEach(function (key) {
      const value = entry.fields[key];
      // undefined — поле было удалено (например, остаток «без лимита»).
      if (value === undefined) delete p[key];
      else p[key] = value;
    });
  });
  return list;
}

// `cacheTime` — «возраст» данных, а не момент отрисовки. Иначе перерисовка
// из старого localStorage помечала бы кэш свежим и следующие 30 минут
// Firestore вообще не опрашивался.
function _paintProducts(list, fromLabel, cacheTime) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const painted = applyRecentLocalEdits(list.slice().sort(_stableProductOrderCompare));
  products = painted;
  productsCache = painted;
  productsCacheTime = (typeof cacheTime === 'number' && cacheTime > 0)
    ? cacheTime : Date.now();
  productsReady = true;
  if (typeof renderProductsNow === 'function') renderProductsNow();
  else if (typeof renderProducts === 'function') renderProducts();
  hideSplashScreen();
  console.log('[Products] витрина восстановлена из ' + fromLabel + ':', painted.length);
  return true;
}

// Сетевую догрузку при восстановлении дедуплицируем: ensureProductsVisible
// в bottom-nav дёргает restoreStorefront несколько раз подряд, и без этого
// один возврат с профиля мог стоить трёх чтений всей коллекции.
let _restoreFetch = null;

function _restoreFetchProducts() {
  if (_restoreFetch) return _restoreFetch;
  const fetch = loadProducts({ force: true });
  _restoreFetch = fetch;
  const clear = function () { if (_restoreFetch === fetch) _restoreFetch = null; };
  fetch.then(clear, clear);
  return fetch;
}

// Возврат на главную из профиля/корзины: сразу рисуем то, что уже есть
// (RAM / localStorage), и только если кэша нет — идём в сеть заново.
function restoreStorefront() {
  // Сетью распоряжается background-pause — он выстраивает enableNetwork/
  // disableNetwork в одну очередь. Свой параллельный enableNetwork() здесь
  // сталкивался с его вызовами, а встречные переключения сети роняют
  // очередь SDK. Дёргаем напрямую только если модуля на странице нет.
  var pause = window.KerbenBackgroundPause;
  if (pause && typeof pause.resumeNow === 'function') {
    try { pause.resumeNow(); } catch (e) {}
  } else {
    try {
      if (typeof db !== 'undefined' && db && typeof db.enableNetwork === 'function') {
        db.enableNetwork().catch(function () {});
      }
    } catch (e) {}
  }

  if (Array.isArray(products) && products.length > 0) {
    productsReady = true;
    if (typeof renderProductsNow === 'function') renderProductsNow();
    else if (typeof renderProducts === 'function') renderProducts();
    hideSplashScreen();
    return Promise.resolve(true);
  }
  if (Array.isArray(productsCache) && productsCache.length > 0) {
    if (_paintProducts(productsCache, 'RAM', productsCacheTime)) return Promise.resolve(true);
  }
  try {
    const lsProducts = JSON.parse(localStorage.getItem(LS_PRODUCTS_KEY) || '[]');
    let lsTime = 0;
    try { lsTime = parseInt(localStorage.getItem(LS_PRODUCTS_TIME_KEY) || '0'); } catch (_) {}
    if (_paintProducts(lsProducts, 'localStorage', lsTime)) {
      // Кэш мог протухнуть, пока пользователь сидел в профиле — освежаем в фоне.
      if (Date.now() - lsTime > FRESH_DURATION) _restoreFetchProducts();
      return Promise.resolve(true);
    }
  } catch (e) {}

  if (typeof loadProducts === 'function') {
    return _restoreFetchProducts().then(function () {
      return Array.isArray(products) && products.length > 0;
    }, function () { return false; });
  }
  return Promise.resolve(false);
}

async function _loadProductsCore() {
  const mySeq = ++_loadSeq;
  try {
    // Сразу читаем флаг паузы из localStorage (мгновенно)
    loadWarehousePausedFromLS();

    // Ждём готовности Firebase Auth (анонимный логин). Без этого первый
    // запрос к Firestore может уйти ДО появления request.auth, и правила
    // вида `read: if isAuthed()` развернут его permission-denied. Auth уже
    // запущен в auth.js при загрузке скрипта, обычно ждём <200мс.
    if (typeof kerbenWaitForAuth === 'function') {
      try { await kerbenWaitForAuth(); } catch (e) {}
    }

    // Стартуем real-time слушатель ревизии склада (idempotent — сам следит
    // чтобы не подписаться дважды). Это делает изменения от warehouse-manager
    // мгновенно видимыми на сайте, минуя 15-минутный «свежий» кэш.
    startProductsRevisionListener();

    // 1) Проверяем in-memory кэш (самый быстрый)
    const now = Date.now();
    if (productsCache.length > 0 && (now - productsCacheTime) < CACHE_DURATION) {
      console.log('📦 Загрузка из RAM-кэша');
      // Применяем стабильную сортировку и здесь — на случай если RAM-кэш
      // был наполнен старой версией кода с нестабильной сортировкой.
      products = productsCache.slice().sort(_stableProductOrderCompare);
      productsReady = true;
      renderProducts();
      hideSplashScreen();
      // Обновляем настройки склада с сервера в фоне и перерисовываем,
      // если от этого поменяются остатки на карточках.
      const whBefore = _warehouseSettingsSignature();
      const minOrderBefore = minOrderEnabled;
      const minOrderAmountBefore = minOrderAmount;
      loadWarehousePausedFlag().then(() => {
        if (whBefore !== _warehouseSettingsSignature()) renderProducts();
        // Обновляем корзину если настройки минимальной суммы изменились
        if (minOrderBefore !== minOrderEnabled || minOrderAmountBefore !== minOrderAmount) {
          if (typeof updateCart === 'function') updateCart();
        }
      });
      return;
    }
    
    // 2) Показываем товары из localStorage мгновенно (пока грузим с сервера)
    // ВАЖНО: показываем кэш ЛЮБОГО возраста, лучше старые товары чем
    // пустой экран. Если кэш старее LS_CACHE_DURATION — всё равно
    // покажем, но дальше пойдём в Firestore за свежими данными.
    let showedFromCache = false;
    let shownHash = '';
    let lsAgeMs = Infinity;
    try {
      const lsTime = parseInt(localStorage.getItem(LS_PRODUCTS_TIME_KEY) || '0');
      lsAgeMs = now - lsTime;
      const lsProducts = JSON.parse(localStorage.getItem(LS_PRODUCTS_KEY) || '[]');
      if (Array.isArray(lsProducts) && lsProducts.length > 0) {
        lsProducts.sort(_stableProductOrderCompare);
        products = applyRecentLocalEdits(lsProducts);
        productsReady = true;
        renderProducts();
        showedFromCache = true;
        shownHash = _productsRenderHash(products);
        hideSplashScreen();
        productsCache = lsProducts;
        productsCacheTime = now - Math.min(lsAgeMs, CACHE_DURATION);
        console.log('📦 Мгновенная загрузка из localStorage:', lsProducts.length, 'товаров (возраст: ' + Math.round(lsAgeMs/60000) + ' мин)');
      }
    } catch(e) { /* localStorage может быть недоступен */ }

    // ОПТИМИЗАЦИЯ COSTS: если кэш моложе FRESH_DURATION — ВООБЩЕ не дергаем
    // Firestore. Раньше каждый визит дотягивал 5000 товаров «для свежести»,
    // даже если localStorage был совсем недавним. Это съедало ~80% всех
    // Read Ops. Теперь свежий кэш = ноль чтений на визит.
    if (showedFromCache && lsAgeMs < FRESH_DURATION) {
      // Только проверим флаг паузы складов и настройки минимального заказа
      // (это дешёво — 1-3 doc reads, и нужно для корректного UI).
      // Товары уже на экране, посчитанные по настройкам из localStorage;
      // если с сервера приехали другие — пересчитываем остатки.
      const whBefore = _warehouseSettingsSignature();
      loadWarehousePausedFlag().then(() => {
        if (whBefore !== _warehouseSettingsSignature()) renderProducts();
        if (typeof updateCart === 'function') updateCart();
      });
      // Догружаем категории продавцов, если ещё не кэшированы
      try { if (typeof sellerCategoriesLoaded !== 'undefined' && !sellerCategoriesLoaded) loadSellerCategoriesCache(); } catch(e) {}
      return;
    }

    // 3) Загружаем свежие данные с Firebase (в фоне если кэш показан)
    console.log('Loading products from Firebase... (возраст кэша: ' + Math.round(lsAgeMs/60000) + ' мин)');
    if (!showedFromCache) productsReady = false;

    // enablePersistence() асинхронный: .get(), стартовавший параллельно,
    // у Firebase зависает навсегда. Ждём готовности кэша (с потолком 2с).
    if (typeof window !== 'undefined' && window._kerbenPersistenceReady) {
      try {
        await Promise.race([
          window._kerbenPersistenceReady,
          new Promise(function (r) { setTimeout(r, 2000); })
        ]);
      } catch (_) {}
    }
    
    // Грузим флаг паузы складов параллельно с товарами
    const pausePromise = loadWarehousePausedFlag();
    
    // ОПТИМИЗАЦИЯ COSTS: жёсткий лимит 5000 товаров для защиты от
    // «убежавшего» расхода. Магазин с >5000 SKU — редкость; при
    // необходимости поднять лимит здесь.
    //
    // ВАЖНО: НЕ используем .orderBy('order') в запросе Firestore.
    // Причины:
    //  1) Firestore с orderBy('order') ПРОПУСКАЕТ документы у которых нет
    //     этого поля (например, товары, добавленные продавцами без order).
    //     Из-за этого часть товаров "исчезала" при загрузке.
    //  2) Сортировку всё равно делаем на клиенте (см. ниже) — там она более
    //     надёжная и стабильная.
    //
    // Защита от race-condition с Firebase Auth: правила products требуют
    // request.auth != null. Если первый запрос ушёл раньше, чем поднялась
    // анонимная/админ сессия — Firestore вернёт permission-denied. В этом
    // случае РЕАЛЬНО ждём появления firebase.auth().currentUser (а не
    // просто фиксированное время) и повторяем запрос до 4 попыток.
    async function _waitForFirebaseUser(maxWaitMs) {
      var deadline = Date.now() + (maxWaitMs || 6000);
      while (Date.now() < deadline) {
        try {
          if (typeof firebase !== 'undefined' && firebase.auth
              && firebase.auth().currentUser) {
            return firebase.auth().currentUser;
          }
        } catch (_) {}
        // Пробуем дёрнуть kerbenWaitForAuth/kerbenEnsureSignedIn,
        // если они есть — это запустит signInAnonymously если ещё не запущен.
        try {
          if (typeof kerbenEnsureSignedIn === 'function') kerbenEnsureSignedIn();
        } catch (_) {}
        await new Promise(function (r) { setTimeout(r, 200); });
      }
      return null;
    }

    let snapshot;
    let _attempt = 0;
    const MAX_ATTEMPTS = 4;
    while (true) {
      try {
        // Перед запросом проверяем что auth user есть. Если нет — ждём.
        try {
          if (typeof firebase !== 'undefined' && firebase.auth
              && !firebase.auth().currentUser) {
            await _waitForFirebaseUser(6000);
          }
        } catch (_) {}
        // Клиент мог развалиться, пока мы ждали auth или persistence:
        // запрос на нём просто сожжёт попытку, лучше сразу взять новый.
        if (_clientLooksDead()) await _reviveFirestore();
        snapshot = await _getProductsSnapshotWithTimeout();
        break; // успех
      } catch (e) {
        _attempt++;
        const code = e && e.code ? e.code : '';
        const msg = e && e.message ? e.message : '';
        const isPerm = code === 'permission-denied'
                    || /permission|insufficient/i.test(msg);
        // Зависший или оборванный запрос: Firestore остался в offline после
        // ухода вкладки в фон — либо клиент SDK развалился целиком. И то,
        // и другое лечится в _reviveFirestore().
        const isStalled = code === 'deadline-exceeded'
                       || code === 'unavailable'
                       || /INTERNAL ASSERTION FAILED/.test(msg);
        if (isStalled && _attempt < MAX_ATTEMPTS) {
          console.warn('[Products] запрос не дошёл (' + (code || msg) + '), попытка',
            _attempt, '— восстанавливаю соединение и пробую ещё раз');
          await _reviveFirestore(e);
          await new Promise(r => setTimeout(r, 400 * _attempt));
          continue;
        }
        if (isPerm && _attempt < MAX_ATTEMPTS) {
          var fbUser = null;
          try { fbUser = firebase.auth().currentUser; } catch (_) {}
          console.warn('[Products] permission-denied, попытка', _attempt,
            '— firebase user:', fbUser ? (fbUser.isAnonymous ? 'anon ' + fbUser.uid.substring(0,6) : fbUser.email) : 'NULL',
            '— жду auth и пробую ещё раз');
          // Реально ждём появления firebase user (до 6 сек)
          await _waitForFirebaseUser(6000);
          // Плюс маленький буфер для прокидки токена в SDK
          await new Promise(r => setTimeout(r, 300 + 300 * _attempt));
          continue;
        }
        // Не permission или попытки кончились — пробрасываем дальше
        throw e;
      }
    }
    // Более новая загрузка уже показала свои данные — не откатываем витрину.
    if (_loadAppliedSeq > mySeq) {
      console.log('[Products] ответ устарел (есть более свежая загрузка) — пропускаю');
      return;
    }
    _loadAppliedSeq = mySeq;

    products = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      products.push({ id: doc.id, ...data });
    });
    // Ответ мог быть отправлен сервером до того, как админ сохранил товар.
    applyRecentLocalEdits(products);
    
    const withPhoto = products.filter(p => p.image).length;
    console.log(`📦 Загружено ${products.length} товаров, с фото: ${withPhoto}`);
    
    // СТАБИЛЬНАЯ СОРТИРОВКА (один и тот же порядок при каждой загрузке).
    // Раньше тут была проблема: если хоть один товар без `order` —
    // ВЕСЬ список перестраивался по названию, и порядок «прыгал».
    // Теперь:
    //  - сортируем по `order` (товары без него уходят в конец)
    //  - при равных `order` — по времени создания (новый позже)
    //  - при равных времени — по id (всегда стабильный финальный тай-брейк)
    products.sort(_stableProductOrderCompare);
    
    // Сохраняем в оба кэша
    productsCache = [...products];
    productsCacheTime = Date.now();

    persistProductsToLocalCache(products);

    productsReady = true;
    
    // Запоминаем настройки склада (из localStorage) перед обновлением с Firebase
    const whBeforeFirebase = _warehouseSettingsSignature();
    // Дождёмся загрузки настроек склада перед финальным рендером — но не
    // дольше пяти секунд. Товары уже получены, и если этот запрос повис
    // (сломанный клиент SDK), держать из-за него пустой экран нельзя:
    // настройки всё равно есть в localStorage.
    try {
      const settingsRead = await _withDeadline(() => pausePromise, 5000);
      // Настройки грузятся параллельно с товарами, поэтому они могли упасть
      // на том клиенте Firestore, который мы потом заменили из-за сбоя SDK.
      // Без них неизвестен главный склад, и остаток показывается суммой всех
      // складов вместо одного. Повторяем запрос на живом клиенте.
      if (settingsRead === false) {
        try { await _withDeadline(() => loadWarehousePausedFlag(), 5000); } catch (_) {}
      }
    } catch (_) {
      // Не дождались — рисуем по локальным настройкам, но когда ответ
      // всё-таки придёт, пересчитаем остатки, если они стали другими.
      const whOnScreen = _warehouseSettingsSignature();
      pausePromise.then(function () {
        if (whOnScreen !== _warehouseSettingsSignature()) renderProducts();
        if (typeof updateCart === 'function') updateCart();
      }, function () {});
    }
    
    // Перерисовываем, если с сервера приехало хоть что-то отличное от
    // нарисованного: другие остатки, цены, состав товаров или настройки
    // склада. Это и есть «открыл сайт — вижу свежие остатки»: кэш
    // показывается мгновенно, а через секунду его сменяют данные сервера.
    if (showedFromCache) {
      const freshHash = _productsRenderHash(products);
      if (freshHash !== shownHash || whBeforeFirebase !== _warehouseSettingsSignature()) {
        console.log('[Products] данные на сервере отличаются от кэша — обновляю витрину');
        renderProducts();
      }
    } else {
      renderProducts();
    }
    
    // Обновляем корзину после загрузки настроек (минимальная сумма заказа)
    if (typeof updateCart === 'function') updateCart();
    
    // Скрываем splash если ещё не скрыт (для случая без кэша)
    hideSplashScreen();
    
    // Загружаем кэш категорий продавцов. Витрина уже отрисована, поэтому
    // ждём недолго — иначе зависший запрос не даёт loadProducts() завершиться
    // и обрывает всё, что app-init делает после неё (корзина, избранное).
    try { await _withDeadline(() => loadSellerCategoriesCache(), 8000); } catch (_) {}
  } catch (error) {
    console.error('Error loading products:', error);
    const code = error && error.code ? error.code : '';
    const msg = error && error.message ? error.message : '';
    const isPerm = code === 'permission-denied'
                || /permission|insufficient/i.test(msg);

    // ВСЕГДА скрываем splash, чтобы пользователь видел хоть что-то.
    hideSplashScreen();

    // ГРАЦИОЗНАЯ ДЕГРАДАЦИЯ при ЛЮБОЙ ошибке (permission-denied, таймаут,
    // обрыв сети): если у нас УЖЕ есть товары на экране (из RAM/localStorage-
    // кэша), не показываем модальную ошибку — пользователь продолжает видеть
    // товары, а в консоль пишем подробности.
    if (Array.isArray(products) && products.length > 0) {
      console.warn('[Products] ошибка фонового обновления (' + (code || msg) +
                   ') — оставляем кэш на экране');
      productsReady = true;
      return;
    }

    // Если кэш в памяти пуст, но в localStorage что-то лежит (даже
    // устаревшее) — лучше показать старые товары, чем пустой экран.
    try {
      const lsRaw = localStorage.getItem(LS_PRODUCTS_KEY) || '[]';
      const lsProducts = JSON.parse(lsRaw);
      if (Array.isArray(lsProducts) && lsProducts.length > 0) {
        lsProducts.sort(_stableProductOrderCompare);
        products = applyRecentLocalEdits(lsProducts);
        productsCache = lsProducts;
        productsCacheTime = Date.now() - CACHE_DURATION;
        productsReady = true;
        if (typeof renderProducts === 'function') renderProducts();
        console.warn('[Products] ' + (code || msg) + ' + пустой RAM — показал устаревший localStorage кэш (',
                     lsProducts.length, 'тов.)');
        return;
      }
    } catch (_) {}

    productsReady = false;
    let fbUserInfo = 'неизвестно';
    try {
      if (typeof firebase !== 'undefined' && firebase.auth) {
        const u = firebase.auth().currentUser;
        fbUserInfo = u ? (u.isAnonymous ? 'аноним' : u.email || 'без email') : 'НЕТ';
      }
    } catch (_) {}

    if (isPerm) {
      Swal.fire({
        icon: 'error',
        title: 'Не удалось загрузить товары',
        html:
          '<div style="text-align:left; font-size:13px;">' +
          'Сервер не разрешил чтение (permission-denied).<br><br>' +
          '<b>Что попробовать:</b><br>' +
          '1. Обновите страницу (Ctrl+F5 / Cmd+Shift+R).<br>' +
          '2. Проверьте интернет.<br>' +
          '3. Если повторяется — в Firebase Console: <b>Authentication → Sign-in method → Anonymous → Enable</b>.<br><br>' +
          '<small>Auth user: ' + fbUserInfo + '</small>' +
          '</div>',
        confirmButtonColor: '#dc3545'
      });
    } else if (code === 'deadline-exceeded' || code === 'unavailable'
               || /INTERNAL ASSERTION FAILED/.test(msg)) {
      // Ручной повтор. Перезапускаем ТОЛЬКО по явному нажатию кнопки и не
      // больше _stalledRetryLimit раз — иначе при закрытии диалога по Esc
      // или при отсутствии сети получался бесконечный цикл перезапусков.
      const canRetry = _stalledManualRetries < _STALLED_MANUAL_RETRY_LIMIT;
      Swal.fire({
        icon: 'warning',
        title: 'Товары не загрузились',
        text: canRetry
          ? 'Сервер не ответил. Проверьте интернет и попробуйте ещё раз.'
          : 'Сервер не отвечает. Проверьте интернет и обновите страницу.',
        showCancelButton: canRetry,
        confirmButtonText: canRetry ? 'Повторить' : 'Понятно',
        cancelButtonText: 'Закрыть',
        confirmButtonColor: '#87CEEB'
      }).then((res) => {
        if (canRetry && res && res.isConfirmed) {
          _stalledManualRetries++;
          // Повтор на том же сломанном клиенте упёрся бы в тот же таймаут.
          _reviveFirestore().then(() => loadProducts({ force: true }));
        }
      });
    } else {
      Swal.fire('Ошибка', 'Не удалось загрузить товары: ' + msg, 'error');
    }
  }
}

// Функция загрузки изображений на ImgBB (для редактирования товаров)
// ВАЖНО: ключ ImgBB можно поменять в одном месте — global.IMGBB_API_KEY.
// Тот же ключ используется в admin-products.html. Если получаешь
// "Invalid API v1 key" — сгенерируй новый на https://api.imgbb.com/
// (Account → Settings → API → Generate key) и подставь сюда.
async function uploadToImgBB(file) {
  if (typeof uploadToFirebaseStorage === 'function' && typeof storage !== 'undefined' && storage) {
    try {
      return await uploadToFirebaseStorage(file, 'products');
    } catch (e) {
      console.warn('⚠️ Firebase Storage не принял фото, пробуем ImgBB:', e && (e.code || e.message));
    }
  }
  console.log('📤 Начинаем загрузку на ImgBB:', file.name);
  
  const apiKey = (typeof window !== 'undefined' && window.IMGBB_API_KEY)
    || 'e33ec8bedb69f464ba02984709267456';
  
  // Конвертируем файл в base64
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64String = reader.result.split(',')[1];
      resolve(base64String);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const formData = new FormData();
  formData.append('image', base64);

  try {
    const res = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
      method: 'POST',
      body: formData
    });

    const data = await res.json();
    console.log('📥 Ответ ImgBB:', data);
    
    if (data.success && data.data.url) {
      console.log('✅ Файл успешно загружен на ImgBB:', data.data.url);
      return data.data.url;
    } else {
      var imgErrMsg = (data.error && data.error.message) || JSON.stringify(data);
      // Понятная подсказка при невалидном ключе.
      if (/invalid api(\s*v\d+)? key/i.test(imgErrMsg)) {
        imgErrMsg += '\n\nКЛЮЧ ImgBB больше не работает. Нужно:\n' +
                     '1) Зайти https://api.imgbb.com → Sign In.\n' +
                     '2) Account → Settings → API → Generate key.\n' +
                     '3) Подставить ключ в window.IMGBB_API_KEY или в js/product-loader.js (строка ~485).';
      }
      throw new Error('Ошибка загрузки на ImgBB: ' + imgErrMsg);
    }
  } catch (err) {
    console.error('❌ Ошибка при загрузке:', err);
    throw err;
  }
}


// addNewExtraPhotoToEdit() определена в gallery.js

// Флаг загрузки категорий
let sellerCategoriesLoaded = false;

// Функция гарантированной загрузки категорий
async function ensureSellerCategoriesLoaded() {
  if (!sellerCategoriesLoaded || cachedSellerCategories.length === 0) {
    await loadSellerCategoriesCache();
    sellerCategoriesLoaded = true;
  }
}

// Функция для генерации опций категорий (включая категории продавцов)
function generateCategoryOptions(currentCat) {
  const standardOptions = [
    { value: 'все', label: 'Все товары' },
    { value: 'ножницы', label: '✂️ Ножницы' },
    { value: 'скотч', label: 'Скотч' },
    { value: 'нож', label: '🔪 Нож' },
    { value: 'корейские', label: 'Корейские товары' },
    { value: 'часы', label: '⌚ Часы' },
    { value: 'электроника', label: '🔌 Электроника' },
    { value: 'бытовые', label: 'Бытовые техники' }
  ];
  
  let html = '';
  
  // Стандартные категории
  standardOptions.forEach(opt => {
    const selected = (currentCat || 'все').toLowerCase() === opt.value ? 'selected' : '';
    html += `<option value="${opt.value}" ${selected}>${opt.label}</option>`;
  });
  
  // Категории продавцов (только официальные из seller_categories)
  if (typeof cachedSellerCategories !== 'undefined' && cachedSellerCategories.length > 0) {
    cachedSellerCategories.forEach(cat => {
      const catLower = cat.toLowerCase();
      if (!standardOptions.find(o => o.value === catLower)) {
        const selected = (currentCat || '').toLowerCase() === catLower ? 'selected' : '';
        html += `<option value="${catLower}" ${selected}>🏪 ${cat}</option>`;
      }
    });
  }
  
  // НЕ добавляем неизвестные категории из товаров - только официальные
  
  return html;
}

// Функция загрузки категорий продавцов
async function loadSellerCategoriesCache() {
  try {
    const standardCategories = ['все', 'ножницы', 'скотч', 'нож', 'корейские', 'часы', 'электроника', 'бытовые'];
    const categories = new Set();

    // Ждём auth перед чтением (правила требуют isAuthed())
    if (typeof kerbenWaitForAuth === 'function') {
      try { await kerbenWaitForAuth(); } catch (e) {}
    }

    // Загружаем ТОЛЬКО из коллекции seller_categories (лимит 500)
    const snapshot = await db.collection('seller_categories').limit(500).get();
    snapshot.forEach(doc => {
      const data = doc.data();
      if (data.name && !standardCategories.includes(data.name.toLowerCase())) {
        categories.add(data.name);
      }
    });
    
    // НЕ добавляем категории из товаров - только официальные из seller_categories
    
    cachedSellerCategories = [...categories];
    console.log('Загружено категорий продавцов:', cachedSellerCategories.length);
  } catch (e) {
    console.log('Ошибка загрузки категорий продавцов:', e);
  }
}
