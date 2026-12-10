const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { URL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'foodmap2026';
const ROOT_DIR = __dirname;
const DB_PATH = path.join(ROOT_DIR, 'data', 'foodmap.db');
const SEED_PATH = path.join(ROOT_DIR, 'data', 'seed.json');
const UPLOAD_DIR = path.join(ROOT_DIR, 'public', 'uploads');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ===========================
// 1. 初始化 SQLite 資料庫與資料表
// ===========================
const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    icon TEXT NOT NULL,
    sub_tags TEXT NOT NULL,
    gradient TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    category_slug TEXT NOT NULL,
    tags TEXT NOT NULL,
    location TEXT DEFAULT '',
    price_range TEXT DEFAULT '$',
    published_at TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    highlight TEXT DEFAULT '',
    content TEXT NOT NULL,
    cover_image TEXT DEFAULT '',
    is_published INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ratings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    score INTEGER NOT NULL CHECK(score >= 1 AND score <= 5),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// 相容舊資料庫：若 posts 尚未有 cover_image 欄位則補上
const postColumns = db.prepare('PRAGMA table_info(posts)').all();
if (!postColumns.some(col => col.name === 'cover_image')) {
  db.exec("ALTER TABLE posts ADD COLUMN cover_image TEXT DEFAULT ''");
}

function seedDatabaseIfEmpty() {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM categories').get();
  if (count === 0) {
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf-8'));

    const insertCat = db.prepare(`
      INSERT INTO categories (slug, name, description, icon, sub_tags, gradient, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const cat of seed.categories) {
      insertCat.run(
        cat.slug,
        cat.name,
        cat.description,
        cat.icon,
        JSON.stringify(cat.subTags),
        cat.gradient,
        cat.sortOrder || 0
      );
    }

    const insertPost = db.prepare(`
      INSERT INTO posts (slug, title, category_slug, tags, location, price_range, published_at, excerpt, highlight, content, cover_image)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const post of seed.posts) {
      insertPost.run(
        post.slug,
        post.title,
        post.categorySlug,
        JSON.stringify(post.tags),
        post.location || '',
        post.priceRange || '$',
        post.publishedAt,
        post.excerpt,
        post.highlight || '',
        JSON.stringify(post.content),
        post.coverImage || ''
      );
    }
  }

  // 若尚無評分資料，為預設文章建立初始推薦評分
  const { ratingCount } = db.prepare('SELECT COUNT(*) AS ratingCount FROM ratings').get();
  if (ratingCount === 0) {
    const existingPosts = db.prepare('SELECT id FROM posts').all();
    const insertRating = db.prepare('INSERT INTO ratings (post_id, score) VALUES (?, ?)');
    for (const p of existingPosts) {
      insertRating.run(p.id, 5);
      insertRating.run(p.id, 4);
    }
  }
}

seedDatabaseIfEmpty();

// ===========================
// 2. 資料格式化與驗證輔助函式
// ===========================
function formatCategoryRow(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon: row.icon,
    subTags: JSON.parse(row.sub_tags),
    gradient: row.gradient,
    sortOrder: row.sort_order,
    postCount: Number(row.post_count || 0)
  };
}

function formatPostRow(row) {
  const count = Number(row.rating_count || 0);
  const avg = count > 0 ? Number(Number(row.avg_rating || 0).toFixed(1)) : 0;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    categorySlug: row.category_slug,
    tags: JSON.parse(row.tags),
    location: row.location,
    priceRange: row.price_range,
    publishedAt: row.published_at,
    excerpt: row.excerpt,
    highlight: row.highlight,
    content: JSON.parse(row.content),
    coverImage: row.cover_image || '',
    avgRating: avg,
    ratingCount: count
  };
}

const POST_SELECT_WITH_RATINGS = `
  SELECT
    p.*,
    COALESCE(AVG(r.score), 0) AS avg_rating,
    COUNT(r.id) AS rating_count
  FROM posts p
  LEFT JOIN ratings r ON r.post_id = p.id
`;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-secret'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('檔案或內容過大（上限 8MB）'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('無效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

function isAdminAuthorized(req) {
  const secret = req.headers['x-admin-secret'] || '';
  return secret === ADMIN_SECRET;
}

// ===========================
// 3. API 路由處理
// ===========================
async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-secret'
    });
    res.end();
    return;
  }

  // GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { status: 'ok', database: 'sqlite' });
  }

  // POST /api/admin/verify
  if (req.method === 'POST' && pathname === '/api/admin/verify') {
    try {
      const body = await readJsonBody(req);
      if (body.secret === ADMIN_SECRET) {
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 401, { ok: false, error: '管理密碼錯誤' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // POST /api/upload (圖片上傳至 public/uploads/)
  if (req.method === 'POST' && pathname === '/api/upload') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: '未授權，請先驗證管理員密碼' });
    }
    try {
      const body = await readJsonBody(req);
      const { filename = 'image.png', dataBase64 = '' } = body;
      const match = String(dataBase64).match(/^data:(image\/(png|jpeg|jpg|webp|gif));base64,(.+)$/i);
      if (!match) {
        return sendJson(res, 400, { error: '僅支援 PNG、JPG、WEBP 或 GIF 圖片格式' });
      }

      const extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
      const ext = extMap[match[1].toLowerCase()] || '.png';
      const safeBase = path.basename(filename, path.extname(filename)).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'food';
      const finalName = `${Date.now()}-${safeBase}${ext}`;
      const buffer = Buffer.from(match[3], 'base64');

      if (buffer.length > 5 * 1024 * 1024) {
        return sendJson(res, 400, { error: '圖片大小不可超過 5MB' });
      }

      fs.writeFileSync(path.join(UPLOAD_DIR, finalName), buffer);
      return sendJson(res, 201, { url: `/public/uploads/${finalName}` });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '圖片上傳失敗' });
    }
  }

  // GET /api/categories
  if (req.method === 'GET' && pathname === '/api/categories') {
    const rows = db.prepare(`
      SELECT c.*, COUNT(p.id) AS post_count
      FROM categories c
      LEFT JOIN posts p ON p.category_slug = c.slug AND p.is_published = 1
      GROUP BY c.id
      ORDER BY c.sort_order ASC
    `).all();
    return sendJson(res, 200, { categories: rows.map(formatCategoryRow) });
  }

  // GET /api/posts
  if (req.method === 'GET' && pathname === '/api/posts') {
    const category = searchParams.get('category') || '';
    const tag = searchParams.get('tag') || '';
    const q = (searchParams.get('q') || '').trim();
    const limit = Number(searchParams.get('limit')) || 0;

    const conditions = ['p.is_published = 1'];
    const params = [];

    if (category) {
      conditions.push('p.category_slug = ?');
      params.push(category);
    }

    if (tag && tag !== '全部') {
      conditions.push('p.tags LIKE ?');
      params.push(`%"${tag}"%`);
    }

    if (q) {
      conditions.push('(p.title LIKE ? OR p.excerpt LIKE ? OR p.location LIKE ? OR p.tags LIKE ?)');
      const pattern = `%${q}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    let sql = `
      ${POST_SELECT_WITH_RATINGS}
      WHERE ${conditions.join(' AND ')}
      GROUP BY p.id
      ORDER BY p.published_at DESC, p.id DESC
    `;

    if (limit > 0) {
      sql += ' LIMIT ?';
      params.push(limit);
    }

    const rows = db.prepare(sql).all(...params);
    return sendJson(res, 200, { posts: rows.map(formatPostRow) });
  }

  // POST /api/posts/:slug/rating (美食推薦評分)
  const ratingMatch = pathname.match(/^\/api\/posts\/([^/]+)\/rating$/);
  if (req.method === 'POST' && ratingMatch) {
    try {
      const slug = decodeURIComponent(ratingMatch[1]);
      const postRow = db.prepare('SELECT id FROM posts WHERE slug = ? AND is_published = 1').get(slug);
      if (!postRow) {
        return sendJson(res, 404, { error: '找不到這篇文章' });
      }

      const body = await readJsonBody(req);
      const score = Number(body.score);
      if (!Number.isInteger(score) || score < 1 || score > 5) {
        return sendJson(res, 400, { error: '評分必須為 1 到 5 的整數' });
      }

      db.prepare('INSERT INTO ratings (post_id, score) VALUES (?, ?)').run(postRow.id, score);
      const stats = db.prepare('SELECT AVG(score) AS avg_rating, COUNT(*) AS rating_count FROM ratings WHERE post_id = ?').get(postRow.id);

      return sendJson(res, 201, {
        avgRating: Number(Number(stats.avg_rating || 0).toFixed(1)),
        ratingCount: Number(stats.rating_count || 0)
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '評分失敗' });
    }
  }

  // GET /api/posts/:slug
  if (req.method === 'GET' && pathname.startsWith('/api/posts/')) {
    const slug = decodeURIComponent(pathname.replace('/api/posts/', ''));
    const row = db.prepare(`
      ${POST_SELECT_WITH_RATINGS}
      WHERE p.slug = ? AND p.is_published = 1
      GROUP BY p.id
    `).get(slug);

    if (!row) {
      return sendJson(res, 404, { error: '找不到這篇文章' });
    }

    const post = formatPostRow(row);
    const relatedRows = db.prepare(`
      ${POST_SELECT_WITH_RATINGS}
      WHERE p.category_slug = ? AND p.slug != ? AND p.is_published = 1
      GROUP BY p.id
      ORDER BY p.published_at DESC
      LIMIT 2
    `).all(post.categorySlug, post.slug);

    return sendJson(res, 200, {
      post,
      related: relatedRows.map(formatPostRow)
    });
  }

  // POST /api/posts (後台新增文章)
  if (req.method === 'POST' && pathname === '/api/posts') {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: '未授權，請先驗證管理員密碼' });
    }
    try {
      const body = await readJsonBody(req);
      const { title, categorySlug, excerpt, content, tags, location, priceRange, highlight, coverImage } = body;

      if (!title || !categorySlug || !excerpt || !content) {
        return sendJson(res, 400, { error: '請填寫標題、分類、摘要與內文' });
      }

      const catExists = db.prepare('SELECT slug FROM categories WHERE slug = ?').get(categorySlug);
      if (!catExists) {
        return sendJson(res, 400, { error: '無效的分類代稱' });
      }

      const slug = `${categorySlug}-${Date.now()}`;
      const today = new Date().toISOString().slice(0, 10);
      const contentArray = Array.isArray(content)
        ? content
        : String(content).split('\n').map(s => s.trim()).filter(Boolean);
      const tagsArray = Array.isArray(tags)
        ? tags
        : String(tags || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);

      const result = db.prepare(`
        INSERT INTO posts (slug, title, category_slug, tags, location, price_range, published_at, excerpt, highlight, content, cover_image)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        slug,
        title.trim(),
        categorySlug,
        JSON.stringify(tagsArray),
        (location || '').trim(),
        priceRange || '$',
        today,
        excerpt.trim(),
        (highlight || '').trim(),
        JSON.stringify(contentArray),
        (coverImage || '').trim()
      );

      const created = db.prepare(`
        ${POST_SELECT_WITH_RATINGS}
        WHERE p.id = ?
        GROUP BY p.id
      `).get(result.lastInsertRowid);

      return sendJson(res, 201, { post: formatPostRow(created) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '新增文章失敗' });
    }
  }

  // PATCH /api/posts/:id (後台編輯文章)
  if (req.method === 'PATCH' && pathname.startsWith('/api/posts/')) {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: '未授權，請先驗證管理員密碼' });
    }
    try {
      const id = Number(pathname.replace('/api/posts/', ''));
      const existing = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
      if (!existing) {
        return sendJson(res, 404, { error: '找不到該文章' });
      }

      const body = await readJsonBody(req);
      const title = body.title !== undefined ? body.title.trim() : existing.title;
      const categorySlug = body.categorySlug !== undefined ? body.categorySlug : existing.category_slug;
      const excerpt = body.excerpt !== undefined ? body.excerpt.trim() : existing.excerpt;
      const location = body.location !== undefined ? body.location.trim() : existing.location;
      const priceRange = body.priceRange !== undefined ? body.priceRange : existing.price_range;
      const highlight = body.highlight !== undefined ? body.highlight.trim() : existing.highlight;
      const coverImage = body.coverImage !== undefined ? body.coverImage.trim() : existing.cover_image;

      const tagsJson = body.tags !== undefined
        ? JSON.stringify(Array.isArray(body.tags) ? body.tags : String(body.tags).split(/[,，]/).map(s => s.trim()).filter(Boolean))
        : existing.tags;

      const contentJson = body.content !== undefined
        ? JSON.stringify(Array.isArray(body.content) ? body.content : String(body.content).split('\n').map(s => s.trim()).filter(Boolean))
        : existing.content;

      db.prepare(`
        UPDATE posts
        SET title = ?, category_slug = ?, tags = ?, location = ?, price_range = ?, excerpt = ?, highlight = ?, content = ?, cover_image = ?
        WHERE id = ?
      `).run(title, categorySlug, tagsJson, location, priceRange, excerpt, highlight, contentJson, coverImage, id);

      const updated = db.prepare(`
        ${POST_SELECT_WITH_RATINGS}
        WHERE p.id = ?
        GROUP BY p.id
      `).get(id);

      return sendJson(res, 200, { post: formatPostRow(updated) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '更新文章失敗' });
    }
  }

  // DELETE /api/posts/:id (後台刪除文章)
  if (req.method === 'DELETE' && pathname.startsWith('/api/posts/')) {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: '未授權，請先驗證管理員密碼' });
    }
    const id = Number(pathname.replace('/api/posts/', ''));
    const existing = db.prepare('SELECT id FROM posts WHERE id = ?').get(id);
    if (!existing) {
      return sendJson(res, 404, { error: '找不到該文章' });
    }
    db.prepare('DELETE FROM ratings WHERE post_id = ?').run(id);
    db.prepare('DELETE FROM posts WHERE id = ?').run(id);
    return sendJson(res, 200, { deleted: true, id });
  }

  return sendJson(res, 404, { error: 'API 路徑不存在' });
}

// ===========================
// 4. 靜態檔案服務
// ===========================
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

function serveStatic(res, pathname) {
  const targetPath = (pathname === '/' || pathname === '/admin' || pathname === '/favorites')
    ? '/index.html'
    : pathname;
  const safePath = path.normalize(targetPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(ROOT_DIR, safePath);

  if (!fullPath.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// ===========================
// 5. 啟動 HTTP 伺服器
// ===========================
const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (urlObj.pathname.startsWith('/api/')) {
    handleApi(req, res, urlObj);
    return;
  }

  serveStatic(res, urlObj.pathname);
});

function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLocalIp();
  console.log('My Food Map 後端伺服器已啟動：');
  console.log(`  電腦端：http://localhost:${PORT}`);
  console.log(`  管理後台：http://localhost:${PORT}/admin`);
  console.log(`  手機端（同 Wi-Fi）：http://${lanIp}:${PORT}`);
});
