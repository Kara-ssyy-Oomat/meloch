// ===========================================
// Модуль загрузки изображений (upload)
// ===========================================

// Добавляем функцию для проверки и исправления URL изображений
function fixImageUrl(url) {
  if (!url) return 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="200" height="200"%3E%3Crect fill="%23ddd" width="200" height="200"/%3E%3Ctext fill="%23999" x="50%25" y="50%25" dominant-baseline="middle" text-anchor="middle" font-family="Arial" font-size="18"%3EНет фото%3C/text%3E%3C/svg%3E';
  
  // Если это просто имя файла (без пути)
  if (!url.includes('/') && !url.startsWith('http')) {
    // Добавляем путь к локальной директории с изображениями
    return './images/' + url;
  }
  
  return url;
}

// === Сжатие фото перед загрузкой ===
// Браузер сам разворачивает фото по EXIF при отрисовке, поэтому только
// уменьшаем и пересохраняем в JPEG: так фото с телефона весит ~200–500 КБ.
async function fixImageOrientation(file) {
  const MAX_SIDE = 1600;
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image_decode_failed'));
      el.src = objectUrl;
    });
    const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) return file;
    return new File([blob], 'photo.jpg', { type: 'image/jpeg', lastModified: Date.now() });
  } catch (e) {
    console.warn('Не удалось сжать фото, загружаем как есть:', e && e.message);
    return file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}


// === Firebase Storage upload helper (постоянное хранение) ===
async function uploadToFirebaseStorage(file, folder = 'products') {
  console.log('📤 Начинаем загрузку на Firebase Storage:', file.name);
  
  // Сначала исправляем ориентацию изображения
  const fixedFile = await fixImageOrientation(file);
  console.log('📤 Загружаем исправленный файл на Firebase Storage');
  
  // Генерируем уникальное имя файла
  const timestamp = Date.now();
  const randomId = Math.random().toString(36).substring(2, 8);
  const extension = fixedFile.type === 'image/jpeg' ? 'jpg'
    : ((file.name || '').split('.').pop() || 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'jpg';
  const fileName = `${folder}/${timestamp}_${randomId}.${extension}`;
  
  // Загружаем на Firebase Storage
  const storageRef = storage.ref(fileName);
  const contentType = /^image\//.test(fixedFile.type || '') ? fixedFile.type : 'image/jpeg';
  const snapshot = await storageRef.put(fixedFile, { contentType, cacheControl: 'public, max-age=31536000' });
  
  // Получаем постоянную ссылку
  const downloadURL = await snapshot.ref.getDownloadURL();
  console.log('✅ Файл успешно загружен на Firebase Storage:', downloadURL);
  
  return downloadURL;
}
