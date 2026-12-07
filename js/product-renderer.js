// ===================================================================
// КЕРБЕН B2B Market — Product Renderer (рендеринг, поиск, цены)
// ===================================================================

// ПАГИНАЦИЯ: показываем товары порциями для быстрой отрисовки
const PRODUCTS_PER_PAGE = 24;
let _currentPage = 1;
let _allFilteredProducts = []; // Все отфильтрованные товары
let _isLoadingMore = false;
let _scrollObserver = null;
let _restoreScrollAfterRender = null; // Позиция скролла для восстановления после рендера

// На iPhone/медленных устройствах полный renderProducts на каждый символ сильно тормозит ввод.
// Поэтому делаем debounce с увеличенной задержкой для iOS.
let _renderProductsInputTimer = null;
let _isComposing = false; // Флаг для iOS автокоррекции
const _isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
const _debounceDelay = _isIOS ? 400 : 150; // Больше задержка для iOS

// УЛЬТРА-ОПТИМИЗАЦИЯ для iOS - максимально быстрый ввод
if (_isIOS) {
  document.addEventListener('DOMContentLoaded', function() {
    // Добавляем мета-тег для отключения зума на input
    const metaViewport = document.querySelector('meta[name="viewport"]');
    if (metaViewport) {
      metaViewport.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
    }
    
    // Стили для ультра-быстрого режима
    const style = document.createElement('style');
    style.id = 'ios-ultra-fast-styles';
    style.textContent = `
      /* ПОЛНОЕ ОТКЛЮЧЕНИЕ ВСЕХ ЭФФЕКТОВ на iOS */
      .admin-product-input {
        transition: none !important;
        animation: none !important;
        -webkit-transition: none !important;
        -webkit-animation: none !important;
        box-shadow: none !important;
        text-shadow: none !important;
        filter: none !important;
        -webkit-filter: none !important;
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }
    `;
    document.head.appendChild(style);
  });
}

function scheduleRenderProducts() {
  if (_isComposing) return; // Не рендерим во время автокоррекции
  clearTimeout(_renderProductsInputTimer);
  _renderProductsInputTimer = setTimeout(() => {
    renderProducts();
  }, _debounceDelay);
}

// Привязка событий к search/sort — после загрузки DOM
document.addEventListener('DOMContentLoaded', function() {
  const searchEl = document.getElementById('search');
  const sortEl = document.getElementById('sort');
  if (searchEl) {
    searchEl.addEventListener('compositionstart', () => { _isComposing = true; });
    searchEl.addEventListener('compositionend', () => { _isComposing = false; scheduleRenderProducts(); });
    searchEl.oninput = scheduleRenderProducts;
  }
  if (sortEl) {
    sortEl.onchange = renderProducts;
  }
});

// === ОПТИМИЗАЦИЯ: Debounced renderProducts ===
// Потолок ожидания: поток частых вызовов не должен бесконечно отодвигать
// отрисовку — иначе витрина остаётся пустой, пока вызовы не прекратятся.
const _RENDER_MAX_WAIT_MS = 400;
let _renderProductsFirstRequest = 0;

function renderProductsDebounced() {
  const now = Date.now();
  if (!_renderProductsPending) _renderProductsFirstRequest = now;
  if (_renderProductsPending && (now - _renderProductsFirstRequest) >= _RENDER_MAX_WAIT_MS) {
    renderProductsNow();
    return;
  }
  if (_renderProductsTimer) {
    clearTimeout(_renderProductsTimer);
  }
  _renderProductsPending = true;
  _renderProductsTimer = setTimeout(() => {
    _renderProductsPending = false;
    _renderProductsTimer = null;
    try { renderProductsCore(); } catch (e) { console.error('[Products] render failed:', e); }
  }, 100); // Ждём 100мс перед рендером
}

function renderProducts() {
  // Нельзя отбрасывать повторные вызовы: иначе рендер, запланированный
  // на пустом `products`, «съедает» последующий вызов уже с данными —
  // а если таймер ещё и не успел сработать (iOS троттлит, пока открыт
  // iframe профиля), витрина остаётся пустой навсегда.
  renderProductsDebounced();
}

// Мгновенный рендер без debounce — для возврата с профиля/корзины.
// Цена на экране. Без наценки возвращает исходное значение.
// Не записывает цену обратно в товар.
function tradeMode() {
  try {
    if (window.KerbenAgentTrade && typeof KerbenAgentTrade.mode === 'function') return KerbenAgentTrade.mode() || '';
  } catch (e) {}
  return '';
}

function tradeStock(p) {
  if (isEditorMode || tradeMode() !== 'sell') return getEffectiveStock(p);
  try {
    var line = window.KerbenAgentTrade && KerbenAgentTrade.saleLine && KerbenAgentTrade.saleLine(p.id);
    return line ? line.qty : 0;
  } catch (e) {}
  return getEffectiveStock(p);
}

function tradePlain(n) {
  if (!isEditorMode && tradeMode() === 'buy') {
    var rounded = Math.round(Number(n) || 0);
    return isFinite(rounded) ? rounded : 0;
  }
  return viewMoney(n);
}

function salePriceOnCard(product) {
  if (!product || isEditorMode || tradeMode() !== 'sell') return null;
  try {
    var line = window.KerbenAgentTrade && KerbenAgentTrade.saleLine && KerbenAgentTrade.saleLine(product.id);
    return line ? line.salePrice : null;
  } catch (e) {}
  return null;
}

function tradeShownPrice(p) {
  if (!p || isEditorMode) return viewMoney(p && p.price);
  if (tradeMode() === 'sell') {
    try {
      var line = window.KerbenAgentTrade && KerbenAgentTrade.saleLine && KerbenAgentTrade.saleLine(p.id);
      if (line) return line.salePrice;
    } catch (e) {}
  }
  if (tradeMode() === 'buy') return tradePlain(p.price);
  return viewMoney(p.price);
}

function viewMoney(n) {
  try {
    if (window.KerbenMarkup && typeof KerbenMarkup.display === 'function') return KerbenMarkup.display(n);
  } catch (e) {}
  return n;
}

function viewNumber(n) {
  if (!isEditorMode && tradeMode() === 'buy') return tradePlain(n);
  try {
    if (window.KerbenMarkup && KerbenMarkup.isActive && KerbenMarkup.isActive()) {
      return Number(KerbenMarkup.price(n)) || 0;
    }
  } catch (e) {}
  return n || 0;
}

// Подпись цены на карточке. Наценка считается от исходной цены, без предварительного округления.
// Для обычного покупателя остаётся прежнее округление до сома.
function shownUnit(n) {
  const num = Number(n);
  const base = isFinite(num) ? num : 0;
  if (!isEditorMode && tradeMode() === 'buy') return Math.round(base);
  try {
    if (window.KerbenMarkup && KerbenMarkup.isActive && KerbenMarkup.isActive()) {
      return KerbenMarkup.display(base);
    }
  } catch (e) {}
  return Math.round(base);
}

function renderProductsNow() {
  if (_renderProductsTimer) {
    clearTimeout(_renderProductsTimer);
    _renderProductsTimer = null;
  }
  _renderProductsPending = false;
  try { renderProductsCore(); } catch (e) { console.error('[Products] render failed:', e); }
}

// Кэш переводов для поиска (чтобы не пересоздавать при каждом вызове)
const _translationCache = new Map();

// Функция для получения переводов и синонимов поискового запроса
function getSearchTranslations(query) {
  // Проверяем кэш
  if (_translationCache.has(query)) return _translationCache.get(query);
  const translations = [];
  
  // Приводим запрос к нижнему регистру для поиска в словаре
  const lowerQuery = query.toLowerCase();
  
  // Словарь популярных переводов (русский ↔ английский)
  const dictionary = {
    // Упаковка и расходники
    'стрейч': ['stretch', 'стреч', 'пленка', 'film'],
    'стреч': ['stretch', 'стрейч', 'пленка', 'film'],
    'stretch': ['стрейч', 'стреч', 'пленка'],
    'пленка': ['film', 'wrap', 'стрейч', 'стреч', 'плёнка'],
    'плёнка': ['film', 'wrap', 'пленка', 'стрейч'],
    'фольга': ['foil', 'tin', 'алюминиевая'],
    'foil': ['фольга', 'алюминиевая'],
    'скотч': ['tape', 'лента', 'adhesive'],
    'tape': ['скотч', 'лента'],
    'пакет': ['bag', 'package'],
    'bag': ['пакет', 'мешок'],
    
    // Инструменты
    'нож': ['knife', 'резак'],
    'knife': ['нож', 'резак'],
    'ножницы': ['scissors', 'ножнички'],
    'scissors': ['ножницы'],
    'молоток': ['hammer'],
    'hammer': ['молоток'],
    'отвертка': ['screwdriver'],
    'screwdriver': ['отвертка', 'отвёртка'],
    
    // Кухонные принадлежности
    'терка': ['grater', 'тёрка'],
    'тёрка': ['grater', 'терка'],
    'grater': ['терка', 'тёрка'],
    'открывалка': ['opener'],
    'opener': ['открывалка'],
    'чесалка': ['peeler'],
    'peeler': ['чесалка', 'овощечистка'],
    
    // Уборка
    'губка': ['sponge', 'мочалка'],
    'sponge': ['губка', 'мочалка'],
    'тряпка': ['cloth', 'салфетка'],
    'cloth': ['тряпка', 'салфетка'],
    'метла': ['broom', 'веник'],
    'broom': ['метла', 'веник'],
    'щетка': ['brush', 'щётка'],
    'brush': ['щетка', 'щётка'],
    
    // Насекомые
    'мухобойка': ['swatter', 'fly', 'мухабой'],
    'мухабой': ['мухобойка', 'swatter'],
    'swatter': ['мухобойка', 'мухабой'],
    'липучка': ['от мух', 'ловушка'],
    
    // Посуда
    'тарелка': ['plate', 'dish'],
    'plate': ['тарелка', 'блюдо'],
    'стакан': ['glass', 'cup'],
    'glass': ['стакан', 'стеклянный'],
    'ложка': ['spoon'],
    'spoon': ['ложка'],
    'вилка': ['fork'],
    'fork': ['вилка'],
    
    // Цвета
    'красный': ['red'],
    'red': ['красный'],
    'синий': ['blue'],
    'blue': ['синий', 'голубой'],
    'зеленый': ['green'],
    'green': ['зеленый', 'зелёный'],
    'желтый': ['yellow'],
    'yellow': ['желтый', 'жёлтый'],
    'черный': ['black'],
    'black': ['черный', 'чёрный'],
    'белый': ['white'],
    'white': ['белый'],
    'серый': ['gray', 'grey'],
    'gray': ['серый'],
    'grey': ['серый']
  };
  
  // Ищем переводы для каждого слова в запросе
  const words = lowerQuery.split(/\s+/);
  for (let word of words) {
    if (dictionary[word]) {
      translations.push(...dictionary[word]);
    }
  }
  
  // Также проверяем весь запрос целиком
  if (dictionary[lowerQuery]) {
    translations.push(...dictionary[lowerQuery]);
  }
  
  const result = [...new Set(translations)]; // Удаляем дубликаты
  // Сохраняем в кэш (максимум 50 записей чтобы не утекала память)
  if (_translationCache.size > 50) _translationCache.clear();
  _translationCache.set(query, result);
  return result;
}

// Глобальный наблюдатель для изображений (чтобы не создавать новые каждый раз)
let globalImageObserver = null;

// Функция отображения товаров (ядро)
function renderProductsCore() {
  // Сохраняем список открытых деталей товаров перед перерисовкой
  const openDetails = [];
  document.querySelectorAll('[id^="product-details-"]').forEach(detail => {
    if (detail.style.display !== 'none') {
      openDetails.push(detail.id);
    }
  });
  
  // Рендер карточек в стиле AliExpress
  const container = document.getElementById('productTable');
  if (!container) return;
  
  // ВАЖНО: Очищаем старые обработчики событий перед очисткой контейнера
  if (globalImageObserver) {
    globalImageObserver.disconnect();
  }
  
  // Очищаем контейнер
  container.innerHTML = '';
  
  // Сбрасываем пагинацию при новом рендере (поиск/фильтр/категория)
  // НО: при редактировании товара сохраняем текущую страницу
  if (_restoreScrollAfterRender === null) {
    _currentPage = 1;
  }
  
  // ОПТИМИЗАЦИЯ: Используем DocumentFragment для пакетного добавления
  const fragment = document.createDocumentFragment();
  
  let filtered = isEditorMode ? products : products.filter(p => !p.blocked);

  // ГЛОБАЛЬНАЯ настройка админа: «Скрывать нет в наличии от клиентов».
  // Хранится в settings/warehouse.hideOutOfStockForClients (см. product-loader.js).
  // Применяется ТОЛЬКО в клиентском режиме (isEditorMode === false),
  // чтобы админ в редакторе продолжал видеть все товары и мог править их.
  // getEffectiveStock() возвращает:
  //   • null → безлимит (склад на паузе целиком) — показываем
  //   • 0    → нет в наличии — скрываем при флаге
  //   • >0   → есть в наличии — показываем
  if (!isEditorMode && tradeMode() === 'sell' && window.KerbenAgentTrade && KerbenAgentTrade.stockItems) {
    const owned = KerbenAgentTrade.stockItems();
    const byId = {};
    products.forEach(p => { if (p && p.id) byId[p.id] = p; });
    filtered = owned.map(item => {
      const found = byId[item.id];
      if (found && !found.blocked) return found;
      return {
        id: item.id,
        title: item.title,
        price: item.buyPrice,
        image: item.image || '',
        category: 'все',
        stock: item.qty
      };
    });
  } else if (!isEditorMode
      && typeof hideOutOfStockForClients !== 'undefined'
      && hideOutOfStockForClients === true) {
    filtered = filtered.filter(p => {
      const s = getEffectiveStock(p);
      return s === null || s > 0;
    });
  }

  // Продавец в режиме редактора видит только свои товары
  if (isEditorMode && userRole === 'seller' && currentSeller) {
    filtered = products.filter(p => p.sellerId === currentSeller.id);
  }
  
  // Корейский менеджер видит только корейские товары и часы
  if (userRole === 'korean') {
    filtered = filtered.filter(p => p.category && (p.category.toLowerCase() === 'корейские' || p.category.toLowerCase() === 'часы'));
  }
  
  // Менеджер бытовых техник видит только бытовые техники
  if (userRole === 'appliances') {
    filtered = filtered.filter(p => p.category && p.category.toLowerCase() === 'бытовые');
  }
  
  // Фильтрация по категории (работает одинаково для всех)
  // Для категорийных менеджеров: в режиме «все» показываем все их категории
  const _isCategoryManager = (userRole === 'korean' || userRole === 'appliances');
  if (currentCategory === 'все') {
    if (!_isCategoryManager && tradeMode() !== 'sell') {
      // Обычный режим: в разделе "Все товары" показываем товары с категорией "все" или без категории.
      // В продаже агента здесь все купленные товары, из любой категории.
      filtered = filtered.filter(p => !p.category || p.category.toLowerCase() === 'все');
    }
    // Для менеджеров — не фильтруем дополнительно, уже отфильтровано по роли
  } else {
    // В других разделах показываем товары только выбранной категории
    filtered = filtered.filter(p => p.category && p.category.toLowerCase() === currentCategory.toLowerCase());
  }
  
  // Поиск по тексту с автоматическим переводом
  const q = (search && search.value) ? search.value.toLowerCase().trim() : '';
  let list = q ? filtered.filter(p => {
    const title = (p.title || '').toLowerCase();
    const desc = (p.description || '').toLowerCase();
    const searchText = title + ' ' + desc;
    
    // Прямое совпадение
    if (searchText.includes(q)) return true;
    
    // Автоматический перевод через словарь синонимов
    const translations = getSearchTranslations(q);
    for (let translation of translations) {
      if (searchText.includes(translation)) return true;
    }
    
    return false;
  }) : filtered;
  
  // Фильтр по цене
  const priceMinEl = document.getElementById('priceMin');
  const priceMaxEl = document.getElementById('priceMax');
  const priceMin = priceMinEl ? parseFloat(priceMinEl.value) : NaN;
  const priceMax = priceMaxEl ? parseFloat(priceMaxEl.value) : NaN;
  
  if (!isNaN(priceMin)) {
    list = list.filter(p => viewNumber(p.price) >= priceMin);
  }
  if (!isNaN(priceMax)) {
    list = list.filter(p => viewNumber(p.price) <= priceMax);
  }
  
  // Фильтр по наличию
  const stockFilterEl = document.getElementById('stockFilter');
  const stockFilter = stockFilterEl ? stockFilterEl.value : 'all';
  
  if (stockFilter === 'instock') {
    list = list.filter(p => {
      const s = getEffectiveStock(p);
      return s === null || s > 0;
    });
  } else if (stockFilter === 'outofstock') {
    list = list.filter(p => {
      const s = getEffectiveStock(p);
      return s !== null && s <= 0;
    });
  }
  
  // Сортировка
  const sortEl = document.getElementById('sort');
  const sortVal = sortEl ? sortEl.value : '';
  
  if (sortVal === 'asc') {
    list.sort((a, b) => viewNumber(a.price) - viewNumber(b.price));
  } else if (sortVal === 'desc') {
    list.sort((a, b) => viewNumber(b.price) - viewNumber(a.price));
  } else if (sortVal === 'name_asc') {
    list.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ru'));
  } else if (sortVal === 'name_desc') {
    list.sort((a, b) => (b.title || '').localeCompare(a.title || '', 'ru'));
  } else if (sortVal === 'new') {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  
  // Сохраняем количество результатов для информационного блока
  lastSearchResults = list.length;

  // ПАГИНАЦИЯ: сохраняем полный список, показываем только первую порцию
  _allFilteredProducts = list;
  const pageList = list.slice(0, PRODUCTS_PER_PAGE * _currentPage);

  pageList.forEach((p, idx) => {
    const card = document.createElement('div');
    card.className = 'product-card' + (isBulkSelectMode && bulkSelectedProducts.has(p.id) ? ' bulk-selected' : '');
    card.setAttribute('data-product-id', p.id);

    const stock = tradeStock(p);
    const hasStock = stock !== null;
    const outOfStock = stock !== null && stock <= 0;
    // Для товаров-пачек показываем "пачка" вместо "шт"
    const unitLabel = p.isPack ? 'пачка' : 'шт';
    // Улучшенная информация о пачке и коробке
    let packInfoHtml = '';
    if (p.showPackInfo && p.packQty) {
      packInfoHtml = `
        <div style="background:#f3e5f5;border-radius:6px;padding:6px 8px;margin:4px 0;font-size:11px;">
          <div style="color:#7b1fa2;font-weight:700;">📦 1 пачка = ${p.packQty} шт</div>
        </div>
      `;
    }
    // Остатка меньше минимальной партии — продаём его целиком
    const remainderOnly = isRemainderOnly(p, stock);
    const minPurchaseQty = getMinPurchaseQty(p, stock);
    // «Штук в коробке» = 0 — покупка коробками у товара отключена, поэтому
    // шаговые кнопки коробок не показываем даже при включённом режиме коробок.
    const boxUnits = getBoxUnits(p.unitsPerBox);
    const boxControls = boxUnits > 0 && (boxPurchaseMode || (p.isPack && p.useQtyButtons));
    const stockHtml = (stock !== null
      ? `<div class="card-stock ${outOfStock ? 'out' : ''}">Остаток: ${outOfStock ? 'Нет' : stock} ${unitLabel}</div>`
      : '')
      + (remainderOnly ? `<div class="card-remainder-note" style="font-size:11px;color:#e65100;background:#fff3e0;padding:4px 6px;border-radius:4px;margin-top:3px;text-align:center;">🔥 Последние ${stock} ${unitLabel} — минимум ${p.minQty}, берём остаток целиком</div>` : '');
    const blockedBadgeHtml = (p.blocked || outOfStock) ? `<div class="blocked-badge">🚫</div>` : '';
    // Добавляем значок пачки
    const packBadgeHtml = p.isPack ? `<div class="pack-badge">ПАЧКА</div>` : '';
    // Добавляем значок галереи если есть дополнительные фото
    const hasExtraImages = p.extraImages && Array.isArray(p.extraImages) && p.extraImages.length > 0;
    const galleryBadgeHtml = hasExtraImages ? `<div class="product-gallery-badge" onclick="event.stopPropagation(); showProductGallery('${p.id}')">📷 +${p.extraImages.length}</div>` : '';
    // Добавляем кнопку избранного (сердечко) - только для обычных пользователей
    const heartIcon = isFavorite(p.id) 
      ? '<svg viewBox="0 0 24 24" width="24" height="24" fill="#e91e63" stroke="none"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#333" stroke-width="2"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
    const favoriteHtml = !isAdmin ? `<button class="favorite-btn ${isFavorite(p.id) ? 'active' : ''}" data-product-id="${p.id}" onclick="event.stopPropagation(); toggleFavorite('${p.id}', this)">${heartIcon}</button>` : '';
    const buyDisabledAttr = outOfStock ? 'disabled' : '';
    const qtyDisabledAttr = outOfStock ? 'disabled' : '';
    const buyLabel = outOfStock ? 'Нет в наличии' : 'Купить';

    // Продавец видит кнопку "Редактировать" только на своих товарах в режиме редактора
    const isSellerOwnProduct = (userRole === 'seller' && currentSeller && p.sellerId === currentSeller.id);
    const showEditorCard = isEditorMode && (userRole !== 'seller' || isSellerOwnProduct);

    card.innerHTML = `
        <div class="card-image" style="position:relative; background:#f0f0f0;">
        ${isBulkSelectMode && showEditorCard ? `<input type="checkbox" class="bulk-checkbox" ${bulkSelectedProducts.has(p.id) ? 'checked' : ''} onclick="event.stopPropagation(); toggleBulkSelectProduct('${p.id}')" />` : ''}
        ${blockedBadgeHtml}
        ${packBadgeHtml}
        ${galleryBadgeHtml}
        ${favoriteHtml}
        ${p.createdAt && (Date.now() - p.createdAt) < 4 * 24 * 60 * 60 * 1000 ? `<div class="new-badge">NEW</div>` : ''}
        ${isEditorMode ? `<div style="position:absolute;top:5px;left:5px;background:rgba(0,123,255,0.9);color:white;padding:4px 8px;border-radius:4px;font-size:12px;font-weight:bold;z-index:1;">#${idx + 1}</div>` : ''}
        ${p.image ? `<img referrerpolicy="no-referrer" ${idx >= 6 ? 'loading="lazy" ' : ''}decoding="async" src="${getImageUrl(p.image, 300)}" alt="${p.title || ''}" onclick="${isBulkSelectMode && showEditorCard ? `event.stopPropagation(); toggleBulkSelectProduct('${p.id}')` : `openProductImage('${p.id}')`}" onerror="handleImageError(this, '${p.image}')" style="cursor:pointer; width:100%; height:100%; object-fit:contain;">` : `<div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);color:#999;font-size:14px;text-align:center;">📷 Нет фото</div>`}
      </div>
      <div class="card-body"
        ${showEditorCard ? `
          <!-- Компактная карточка для режима редактора -->
          <div style="font-weight:600; color:#333; font-size:14px; margin-bottom:6px;">${p.title||'Товар'}</div>
          <div style="display:flex; gap:8px; align-items:center; margin-bottom:6px; flex-wrap:wrap;">
            <span style="font-size:16px; font-weight:700; color:#e53935;">${p.price||0} сом</span>
          </div>
          <div style="font-size:12px; color:#666; margin-bottom:4px;">
            ${stock !== null ? `📦 Остаток: ${stock}` : '📦 Без лимита'} ${p.isPack ? '| 📦 Пачка' : ''}
          </div>
          ${primaryWarehouseId && p.warehouseStock ? ((whQty) => {
            const has = typeof whQty === 'number';
            const clr = !has ? '#888' : whQty <= 0 ? '#c62828' : whQty <= 10 ? '#e65100' : '#2e7d32';
            const bg = !has ? '#f5f5f5' : whQty <= 0 ? '#ffebee' : whQty <= 10 ? '#fff3e0' : '#e8f5e9';
            return '<div style="font-size:12px;font-weight:700;color:' + clr + ';background:' + bg + ';padding:4px 8px;border-radius:6px;margin-bottom:8px;">🏭 Гл. склад: ' + (has ? whQty + ' шт' : '—') + '</div>';
          })(p.warehouseStock[primaryWarehouseId]) : ''}
          <button onclick="openEditProductModal('${p.id}')" style="width:100%; background:linear-gradient(135deg,#007bff,#0056b3); color:white; border:none; padding:12px; border-radius:8px; cursor:pointer; font-size:14px; font-weight:600;">✏️ Редактировать</button>
        ` : `
          <div class="card-title"><div>${p.title||''}</div></div>
          ${packInfoHtml}
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <div class="card-price">${(tradeShownPrice(p) || '0')} сом${p.isPack ? ' / пачка' : ''}</div>
            ${p.oldPrice && tradeMode() === '' ? `<div class="card-oldprice">${tradePlain(p.oldPrice)} сом</div>` : ''}
          </div>
          ${p.showPricePerUnit && p.isPack && p.packQty ? `<div style="font-size:12px;color:#7b1fa2;background:#f3e5f5;padding:4px 8px;border-radius:4px;margin-top:3px;">💰 1 шт = <span style="font-weight:700;color:#e53935;">${(viewNumber(p.price) / (p.packQty || 1)).toFixed(2)}</span> сом${p.optPrice ? ` | Опт: <span style="font-weight:700;color:#007bff;">${(viewNumber(p.optPrice) / (p.packQty || 1)).toFixed(2)}</span> сом/шт` : ''}</div>` : ''}
          <div class="card-opt-info" data-opt-id="${p.id}" style="font-size:12px;color:#007bff;margin-top:2px;">
            ${tradeMode() !== 'sell' && p.optPrice && p.optQty ? `Опт: ${tradePlain(p.optPrice)} сом/${p.isPack ? 'пачка' : 'шт'} при ${p.optQty} ${p.isPack ? 'пачек' : 'шт'}` : ''}
          </div>
          ${stockHtml}
          ${(p.category === 'корейские' || p.category === 'часы' || p.category === 'электроника') && p.description ? `
            <div style="display:flex; flex-direction:column; margin-top:6px;">
              <button onclick="showProductDetailModal('${p.id}')" style="width:100%; padding:8px; background:linear-gradient(135deg, #ff9800, #f57c00); color:white; border:none; border-radius:6px 6px 0 0; cursor:pointer; font-size:13px; font-weight:500; margin:0;">📝 Описание товара</button>
              ${boxControls ? `
                <div class="pack-controls" style="background:#f8f9fa; padding:12px; border-radius:0 0 6px 6px;">
                  <button class="pack-btn" onclick="decrementPack('${p.id}')" ${outOfStock ? 'disabled' : ''}>−</button>
                  <div class="pack-qty-display" id="pack-qty-${p.id}" style="width:90px;text-align:center;font-size:18px;font-weight:700;border:2px solid #4caf50;border-radius:8px;padding:10px 5px;background:#e8f5e9;display:inline-block;min-height:24px;color:#2e7d32;">0 шт</div>
                  <button class="pack-btn" onclick="incrementPack('${p.id}', this)" ${outOfStock ? 'disabled' : ''}>+</button>
                </div>
                <div class="box-mode-hint" style="font-size:11px;color:#2e7d32;background:#e8f5e9;padding:6px;border-radius:4px;text-align:center;margin-top:4px;font-weight:600;">📦 +1 нажатие = ${boxUnits} шт (коробка)</div>
              ` : (p.useQtyButtons && !p.isPack ? `
                <div class="pack-controls" style="background:#f8f9fa; padding:12px; border-radius:0 0 6px 6px;">
                  <button class="pack-btn" onclick="decrementQty('${p.id}')" ${outOfStock ? 'disabled' : ''}>−</button>
                  <div contenteditable="true" class="pack-qty-display" id="qty-display-${p.id}" style="width:70px;text-align:center;font-size:18px;font-weight:700;border:2px solid #90caf9;border-radius:8px;padding:10px 5px;background:#fff;display:inline-block;min-height:24px;" ${outOfStock ? 'contenteditable="false"' : ''}>0</div>
                  <button class="pack-btn" onclick="incrementQty('${p.id}', this)" ${outOfStock ? 'disabled' : ''}>+</button>
                </div>
                <button onclick="applyQtyInput('${p.id}')" style="width:100%;margin-top:4px;padding:8px;background:#1565c0;color:white;border:none;border-radius:6px;font-weight:600;cursor:pointer;">✔ Применить</button>
                ${minPurchaseQty > 1 ? `<div style="font-size:10px;color:#1565c0;background:#e3f2fd;padding:4px 6px;border-radius:0 0 6px 6px;text-align:center;">💡 Каждое нажатие + добавляет ${minPurchaseQty} шт</div>` : ''}
              ` : `
                <div style="display:flex; gap:0; margin:0; padding:0;">
                  <input type="text" inputmode="numeric" value="${minPurchaseQty}" class="card-qty-input" data-product-id="${p.id}" style="text-align:center; font-size:16px; border-radius:0 0 0 6px; margin:0; flex:1;" oninput="updateCardPrice(this, '${p.id}'); this.dataset.lastValue=this.value;" onfocus="this.dataset.lastValue=this.value; this.select();" placeholder="${p.isPack ? 'пачек' : 'шт'}" ${qtyDisabledAttr} />
                  <button onclick="addToCartById('${p.id}', this)" style="background:linear-gradient(90deg,#ff7a00,#ff3b00); color:white; border:none; padding:8px 12px; border-radius:0 0 6px 0; cursor:pointer; margin:0; flex:1;" ${buyDisabledAttr}>${buyLabel}</button>
                </div>
              `)}
            </div>
          ` : `
          ${boxControls ? `
            <div class="pack-controls" style="margin-top:6px;">
              <button class="pack-btn" onclick="decrementPack('${p.id}')" ${outOfStock ? 'disabled' : ''}>−</button>
              <div class="pack-qty-display" id="pack-qty-${p.id}" style="width:90px;text-align:center;font-size:18px;font-weight:700;border:2px solid #4caf50;border-radius:8px;padding:10px 5px;background:#e8f5e9;display:inline-block;min-height:24px;color:#2e7d32;">0 шт</div>
              <button class="pack-btn" onclick="incrementPack('${p.id}', this)" ${outOfStock ? 'disabled' : ''}>+</button>
            </div>
            <div class="box-mode-hint" style="font-size:11px;color:#2e7d32;background:#e8f5e9;padding:6px;border-radius:4px;text-align:center;margin-top:4px;font-weight:600;">📦 +1 нажатие = ${boxUnits} шт (коробка)</div></div>
          ` : (p.useQtyButtons && !p.isPack ? `
            <div class="pack-controls" style="margin-top:6px;">
              <button class="pack-btn" onclick="decrementQty('${p.id}')" ${outOfStock ? 'disabled' : ''}>−</button>
              <div contenteditable="true" class="pack-qty-display" id="qty-display-${p.id}" style="width:70px;text-align:center;font-size:18px;font-weight:700;border:2px solid #90caf9;border-radius:8px;padding:10px 5px;background:#fff;display:inline-block;min-height:24px;" ${outOfStock ? 'contenteditable="false"' : ''}>0</div>
              <button class="pack-btn" onclick="incrementQty('${p.id}', this)" ${outOfStock ? 'disabled' : ''}>+</button>
            </div>
            <button onclick="applyQtyInput('${p.id}')" style="width:100%;margin-top:4px;padding:8px;background:#1565c0;color:white;border:none;border-radius:6px;font-weight:600;cursor:pointer;">✔ Применить</button>
            ${minPurchaseQty > 1 ? `<div style="font-size:10px;color:#1565c0;background:#e3f2fd;padding:4px 6px;border-radius:4px;text-align:center;margin-top:4px;">💡 Каждое нажатие + добавляет ${minPurchaseQty} шт</div>` : ''}
          ` : `
            <div class="card-actions" style="margin-top:6px;">
              <input type="text" inputmode="numeric" value="${minPurchaseQty}" class="card-qty-input" data-product-id="${p.id}" style="text-align:center; font-size:16px;" oninput="updateCardPrice(this, '${p.id}'); this.dataset.lastValue=this.value;" onfocus="this.dataset.lastValue=this.value; this.select();" placeholder="${p.isPack ? 'пачек' : 'шт'}" ${qtyDisabledAttr} />
              <button onclick="addToCartById('${p.id}', this)" ${buyDisabledAttr}>${buyLabel}</button>
            </div>
          `)}
          `}
        `}
      </div>
    `;

    fragment.appendChild(card);
    // Непосредственно обновляем цену на карточке в зависимости от текущего значения поля количества
    try {
      const qtyInput = card.querySelector('.card-qty-input');
      if (qtyInput) updateCardPriceNow(qtyInput, p.id);
    } catch (e) {
      console.error('updateCardPrice init error', e);
    }
  });

  // ОПТИМИЗАЦИЯ: Одно обновление DOM вместо множества
  // (контейнер уже очищен в начале функции)
  container.appendChild(fragment);
  
  // Улучшенная ленивая загрузка изображений
  // ВАЖНО: Используем ОДИН глобальный наблюдатель вместо создания нового каждый раз
  // Браузер сам управляет загрузкой через loading="lazy"

  // ПАГИНАЦИЯ: добавляем "Загрузить ещё" если есть ещё товары
  if (_allFilteredProducts.length > PRODUCTS_PER_PAGE * _currentPage) {
    const remaining = _allFilteredProducts.length - (PRODUCTS_PER_PAGE * _currentPage);
    const loadMoreDiv = document.createElement('div');
    loadMoreDiv.id = 'loadMoreProducts';
    loadMoreDiv.style.cssText = 'grid-column:1/-1;text-align:center;padding:20px;';
    loadMoreDiv.innerHTML = `
      <button onclick="loadMoreProducts()" style="background:linear-gradient(135deg,#667eea,#764ba2);color:white;border:none;padding:14px 40px;border-radius:25px;font-size:16px;font-weight:600;cursor:pointer;box-shadow:0 4px 15px rgba(102,126,234,0.4);">
        Показать ещё (${remaining} товаров)
      </button>
    `;
    container.appendChild(loadMoreDiv);
    
    // Авто-загрузка при скроле к низу
    if (_scrollObserver) _scrollObserver.disconnect();
    _scrollObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting && !_isLoadingMore) {
          loadMoreProducts();
        }
      });
    }, { rootMargin: '200px' });
    _scrollObserver.observe(loadMoreDiv);
  }

  // Восстанавливаем открытые детали после перерисовки
  openDetails.forEach(detailId => {
    const detail = document.getElementById(detailId);
    if (detail) {
      detail.style.display = 'block';
      // Обновляем текст кнопки
      const productId = detailId.replace('product-details-', '');
      const card = document.querySelector(`[data-product-id="${productId}"]`);
      if (card) {
        const btn = card.querySelector('button[onclick^="toggleProductDetails"]');
        if (btn) btn.textContent = '▲ Скрыть';
      }
    }
  });

  // Инициализируем отображение количества для товаров-пачек и с кнопками +/-
  products.forEach(p => {
    if (p.isPack) {
      updatePackDisplay(p.id);
    }
    if (p.useQtyButtons) {
      updateQtyDisplay(p.id);
    }
  });

  // Восстанавливаем позицию скролла после редактирования товара
  if (_restoreScrollAfterRender !== null) {
    const y = _restoreScrollAfterRender;
    _restoreScrollAfterRender = null;
    // Множественные попытки для iOS
    window.scrollTo(0, y);
    requestAnimationFrame(function() {
      window.scrollTo(0, y);
      setTimeout(function() { window.scrollTo(0, y); }, 50);
      setTimeout(function() { window.scrollTo(0, y); }, 150);
    });
  }
}

// ПАГИНАЦИЯ: подгрузка следующей порции товаров без полной перерисовки
function loadMoreProducts() {
  if (_isLoadingMore || !_allFilteredProducts.length) return;
  _isLoadingMore = true;
  
  const container = document.getElementById('productTable');
  
  // Удаляем кнопку "Загрузить ещё"
  const loadMoreEl = document.getElementById('loadMoreProducts');
  if (loadMoreEl) loadMoreEl.remove();
  
  _currentPage++;
  const start = PRODUCTS_PER_PAGE * (_currentPage - 1);
  const end = PRODUCTS_PER_PAGE * _currentPage;
  const nextBatch = _allFilteredProducts.slice(start, end);
  
  if (!nextBatch.length) {
    _isLoadingMore = false;
    return;
  }
  
  const fragment = document.createDocumentFragment();
  
  nextBatch.forEach((p, batchIdx) => {
    const idx = start + batchIdx;
    const card = document.createElement('div');
    card.className = 'product-card' + (isBulkSelectMode && bulkSelectedProducts.has(p.id) ? ' bulk-selected' : '');
    card.setAttribute('data-product-id', p.id);
    
    const stock = tradeStock(p);
    const hasStock = stock !== null;
    const outOfStock = stock !== null && stock <= 0;
    const unitLabel = p.isPack ? 'пачка' : 'шт';
    let packInfoHtml = '';
    if (p.showPackInfo && p.packQty) {
      packInfoHtml = `<div style="background:#f3e5f5;border-radius:6px;padding:6px 8px;margin:4px 0;font-size:11px;"><div style="color:#7b1fa2;font-weight:700;">📦 1 пачка = ${p.packQty} шт</div></div>`;
    }
    const remainderOnly = isRemainderOnly(p, stock);
    const minPurchaseQty = getMinPurchaseQty(p, stock);
    const stockHtml = (stock !== null
      ? `<div class="card-stock ${outOfStock ? 'out' : ''}">Остаток: ${outOfStock ? 'Нет' : stock} ${unitLabel}</div>`
      : '')
      + (remainderOnly ? `<div class="card-remainder-note" style="font-size:11px;color:#e65100;background:#fff3e0;padding:4px 6px;border-radius:4px;margin-top:3px;text-align:center;">🔥 Последние ${stock} ${unitLabel} — минимум ${p.minQty}, берём остаток целиком</div>` : '');
    const blockedBadgeHtml = (p.blocked || outOfStock) ? `<div class="blocked-badge">🚫</div>` : '';
    const packBadgeHtml = p.isPack ? `<div class="pack-badge">ПАЧКА</div>` : '';
    const hasExtraImages = p.extraImages && Array.isArray(p.extraImages) && p.extraImages.length > 0;
    const galleryBadgeHtml = hasExtraImages ? `<div class="product-gallery-badge" onclick="event.stopPropagation(); showProductGallery('${p.id}')">📷 +${p.extraImages.length}</div>` : '';
    const heartIcon = isFavorite(p.id) 
      ? '<svg viewBox="0 0 24 24" width="24" height="24" fill="#e91e63" stroke="none"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#333" stroke-width="2"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
    const favoriteHtml = !isAdmin ? `<button class="favorite-btn ${isFavorite(p.id) ? 'active' : ''}" data-product-id="${p.id}" onclick="event.stopPropagation(); toggleFavorite('${p.id}', this)">${heartIcon}</button>` : '';
    const buyDisabledAttr = outOfStock ? 'disabled' : '';
    const qtyDisabledAttr = outOfStock ? 'disabled' : '';
    const buyLabel = outOfStock ? 'Нет в наличии' : 'Купить';

    // Логика редактора — такая же как в основном рендере
    const isSellerOwnProduct = (userRole === 'seller' && currentSeller && p.sellerId === currentSeller.id);
    const showEditorCard = isEditorMode && (userRole !== 'seller' || isSellerOwnProduct);
    
    card.innerHTML = `
      <div class="card-image" style="position:relative; background:#f0f0f0;">
        ${isBulkSelectMode && showEditorCard ? `<input type="checkbox" class="bulk-checkbox" ${bulkSelectedProducts.has(p.id) ? 'checked' : ''} onclick="event.stopPropagation(); toggleBulkSelectProduct('${p.id}')" />` : ''}
        ${blockedBadgeHtml}${packBadgeHtml}${galleryBadgeHtml}${favoriteHtml}
        ${p.createdAt && (Date.now() - p.createdAt) < 4 * 24 * 60 * 60 * 1000 ? `<div class="new-badge">NEW</div>` : ''}
        ${isEditorMode ? `<div style="position:absolute;top:5px;left:5px;background:rgba(0,123,255,0.9);color:white;padding:4px 8px;border-radius:4px;font-size:12px;font-weight:bold;z-index:1;">#${idx + 1}</div>` : ''}
        ${p.image ? `<img referrerpolicy="no-referrer" ${idx >= 6 ? 'loading="lazy" ' : ''}decoding="async" src="${getImageUrl(p.image, 300)}" alt="${p.title || ''}" onclick="${isBulkSelectMode && showEditorCard ? `event.stopPropagation(); toggleBulkSelectProduct('${p.id}')` : `openProductImage('${p.id}')`}" onerror="handleImageError(this, '${p.image}')" style="cursor:pointer; width:100%; height:100%; object-fit:contain;">` : `<div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);color:#999;font-size:14px;text-align:center;">📷 Нет фото</div>`}
      </div>
      <div class="card-body"
        ${showEditorCard ? `
          <div style="font-weight:600; color:#333; font-size:14px; margin-bottom:6px;">${p.title||'Товар'}</div>
          <div style="display:flex; gap:8px; align-items:center; margin-bottom:6px; flex-wrap:wrap;">
            <span style="font-size:16px; font-weight:700; color:#e53935;">${p.price||0} сом</span>
          </div>
          <div style="font-size:12px; color:#666; margin-bottom:4px;">
            ${stock !== null ? `📦 Остаток: ${stock}` : '📦 Без лимита'} ${p.isPack ? '| 📦 Пачка' : ''}
          </div>
          ${primaryWarehouseId && p.warehouseStock ? ((whQty) => {
            const has = typeof whQty === 'number';
            const clr = !has ? '#888' : whQty <= 0 ? '#c62828' : whQty <= 10 ? '#e65100' : '#2e7d32';
            const bg = !has ? '#f5f5f5' : whQty <= 0 ? '#ffebee' : whQty <= 10 ? '#fff3e0' : '#e8f5e9';
            return '<div style="font-size:12px;font-weight:700;color:' + clr + ';background:' + bg + ';padding:4px 8px;border-radius:6px;margin-bottom:8px;">🏭 Гл. склад: ' + (has ? whQty + ' шт' : '—') + '</div>';
          })(p.warehouseStock[primaryWarehouseId]) : ''}
          <button onclick="openEditProductModal('${p.id}')" style="width:100%; background:linear-gradient(135deg,#007bff,#0056b3); color:white; border:none; padding:12px; border-radius:8px; cursor:pointer; font-size:14px; font-weight:600;">✏️ Редактировать</button>
        ` : `
        <div class="card-title"><div>${p.title||''}</div></div>
        ${packInfoHtml}
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <div class="card-price">${(tradeShownPrice(p) || '0')} сом${p.isPack ? ' / пачка' : ''}</div>
          ${p.oldPrice && tradeMode() === '' ? `<div class="card-oldprice">${tradePlain(p.oldPrice)} сом</div>` : ''}
        </div>
        <div class="card-opt-info" data-opt-id="${p.id}" style="font-size:12px;color:#007bff;margin-top:2px;">
          ${tradeMode() !== 'sell' && p.optPrice && p.optQty ? `Опт: ${tradePlain(p.optPrice)} сом/${p.isPack ? 'пачка' : 'шт'} при ${p.optQty} ${p.isPack ? 'пачек' : 'шт'}` : ''}
        </div>
        ${stockHtml}
        <div class="card-actions" style="margin-top:6px;">
          <input type="text" inputmode="numeric" value="${minPurchaseQty}" class="card-qty-input" data-product-id="${p.id}" style="text-align:center; font-size:16px;" oninput="updateCardPrice(this, '${p.id}'); this.dataset.lastValue=this.value;" onfocus="this.dataset.lastValue=this.value; this.select();" placeholder="${p.isPack ? 'пачек' : 'шт'}" ${qtyDisabledAttr} />
          <button onclick="addToCartById('${p.id}', this)" ${buyDisabledAttr}>${buyLabel}</button>
        </div>
        `}
      </div>
    `;
    
    fragment.appendChild(card);
    try {
      const qtyInput = card.querySelector('.card-qty-input');
      if (qtyInput) updateCardPriceNow(qtyInput, p.id);
    } catch (e) {}
  });
  
  container.appendChild(fragment);
  
  // Наблюдаем за новыми изображениями
  // Обновляем пачки/количество
  nextBatch.forEach(p => {
    if (p.isPack && typeof updatePackDisplay === 'function') updatePackDisplay(p.id);
    if (p.useQtyButtons && typeof updateQtyDisplay === 'function') updateQtyDisplay(p.id);
  });
  
  // Добавляем кнопку "ещё" если остались товары
  if (_allFilteredProducts.length > end) {
    const remaining = _allFilteredProducts.length - end;
    const loadMoreDiv = document.createElement('div');
    loadMoreDiv.id = 'loadMoreProducts';
    loadMoreDiv.style.cssText = 'grid-column:1/-1;text-align:center;padding:20px;';
    loadMoreDiv.innerHTML = `
      <button onclick="loadMoreProducts()" style="background:linear-gradient(135deg,#667eea,#764ba2);color:white;border:none;padding:14px 40px;border-radius:25px;font-size:16px;font-weight:600;cursor:pointer;box-shadow:0 4px 15px rgba(102,126,234,0.4);">
        Показать ещё (${remaining} товаров)
      </button>
    `;
    container.appendChild(loadMoreDiv);
    
    if (_scrollObserver) _scrollObserver.disconnect();
    _scrollObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting && !_isLoadingMore) {
          loadMoreProducts();
        }
      });
    }, { rootMargin: '200px' });
    _scrollObserver.observe(loadMoreDiv);
  }
  
  _isLoadingMore = false;
}

// Обновляет отображаемую цену в карточке товара в реальном времени
// На iPhone частые oninput могут лагать, поэтому ограничиваем обновления 1 раз/кадр.
const _updateCardPricePending = new WeakMap();

function updateCardPrice(inputEl, productId) {
  try {
    if (!inputEl) return;

    const prev = _updateCardPricePending.get(inputEl);
    if (prev) {
      prev.productId = productId;
      return;
    }

    const state = { productId };
    _updateCardPricePending.set(inputEl, state);
    const raf = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame
      : (cb) => setTimeout(cb, 16);

    raf(() => {
      _updateCardPricePending.delete(inputEl);
      updateCardPriceNow(inputEl, state.productId);
    });
  } catch (err) {
    console.error('updateCardPrice error', err);
  }
}

function updateCardPriceNow(inputEl, productId) {
  try {
    let qty = parseInt(inputEl.value, 10);
    // Если поле пустое или NaN - не трогаем, пусть пользователь вводит
    if (isNaN(qty) || inputEl.value === '') {
      return;
    }
    if (qty < 0) qty = 0;
    
    const product = products.find(p => p.id === productId) || {};
    const card = inputEl.closest && inputEl.closest('.product-card');
    if (!card) return;
    
    // Проверка минимального количества - показываем предупреждение визуально
    const minQty = getMinPurchaseQty(product);
    let minQtyWarning = card.querySelector('.min-qty-warning');
    if (qty < minQty && qty > 0) {
      // Показываем предупреждение о минимальном количестве
      if (!minQtyWarning) {
        minQtyWarning = document.createElement('div');
        minQtyWarning.className = 'min-qty-warning';
        minQtyWarning.style.cssText = 'font-size:11px;color:#c62828;background:#ffebee;padding:4px 8px;border-radius:4px;text-align:center;margin-top:4px;';
        inputEl.parentElement.insertAdjacentElement('afterend', minQtyWarning);
      }
      minQtyWarning.textContent = isRemainderOnly(product)
        ? `⚠️ Остаток ${minQty} шт — только целиком`
        : `⚠️ Минимум: ${minQty} шт`;
      inputEl.style.borderColor = '#c62828';
    } else {
      // Убираем предупреждение
      if (minQtyWarning) minQtyWarning.remove();
      inputEl.style.borderColor = '#ddd';
    }
    
    // Автоматическое округление НЕ делаем при вводе - только при покупке
    // Это позволяет пользователю свободно редактировать поле
    
    const priceEl = card.querySelector('.card-price');
    const basePrice = shownUnit(product.price || 0);
    const optPrice = product.optPrice ? shownUnit(product.optPrice) : null;
    const optQty = product.optQty || null;
    const optInfoEl = card.querySelector('.card-opt-info');
    // Определяем единицу измерения для товара
    const unitLabel = product.isPack ? 'пачек' : 'шт';
    
    // Удаляем информационный блок о количестве если он был
    let qtyInfoEl = card.querySelector('.qty-calculation-info');
    if (qtyInfoEl) {
      qtyInfoEl.remove();
    }

    const saleFixed = salePriceOnCard(product);
    if (saleFixed != null && priceEl) {
      priceEl.textContent = saleFixed + ' сом' + (product.isPack ? ' / пачка' : '');
    } else if (optQty && optPrice && qty >= optQty) {
      if (priceEl) priceEl.textContent = optPrice + ' сом';
      let old = card.querySelector('.card-oldprice');
      if (!old) {
        const span = document.createElement('div');
        span.className = 'card-oldprice';
        span.textContent = basePrice + ' сом';
        span.style.marginLeft = '8px';
        span.style.fontSize = '13px';
        span.style.color = '#888';
        if (priceEl && priceEl.parentNode) priceEl.parentNode.appendChild(span);
      } else {
        old.textContent = basePrice + ' сом';
      }
      if (optInfoEl) {
        optInfoEl.textContent = `Оптовая цена: ${optPrice} сом (при ${optQty} ${unitLabel})`;
        optInfoEl.style.color = '#d32f2f';
        optInfoEl.style.fontWeight = '700';
      }
    } else {
      if (priceEl) priceEl.textContent = basePrice + ' сом';
      const old = card.querySelector('.card-oldprice');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      if (optInfoEl) {
        if (optPrice && optQty) {
          optInfoEl.textContent = `Опт: ${optPrice} сом при ${optQty} ${unitLabel}`;
          optInfoEl.style.color = '#007bff';
          optInfoEl.style.fontWeight = 'normal';
        } else {
          optInfoEl.textContent = '';
        }
      }
    }
  } catch (err) {
    console.error('updateCardPriceNow error', err);
  }
}
