const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { URL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const DB_PATH = path.join(ROOT_DIR, 'data', 'foodmap.db');
const SEED_PATH = path.join(ROOT_DIR, 'data', 'seed.json');

// ===========================
// 1. 初始化 SQLite 資料庫與種子資料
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
    is_published INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

function seedDatabaseIfEmpty() {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM categories').get();
  if (count > 0) return;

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
    INSERT INTO posts (slug, title, category_slug, tags, location, price_range, published_at, excerpt, highlight, content)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      JSON.stringify(post.content)
    );
  }
}

seedDatabaseIfEmpty();

// ===========================
// 2. 資料格式化輔助函式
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
    content: JSON.parse(row.content)
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ===========================
// 3. API 路由處理
// ===========================
async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  // GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { status: 'ok', database: 'sqlite' });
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

    const conditions = ['is_published = 1'];
    const params = [];

    if (category) {
      conditions.push('category_slug = ?');
      params.push(category);
    }

    if (tag && tag !== '全部') {
      conditions.push('tags LIKE ?');
      params.push(`%"${tag}"%`);
    }

    if (q) {
      conditions.push('(title LIKE ? OR excerpt LIKE ? OR location LIKE ? OR tags LIKE ?)');
      const pattern = `%${q}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    let sql = `
      SELECT * FROM posts
      WHERE ${conditions.join(' AND ')}
      ORDER BY published_at DESC, id DESC
    `;

    if (limit > 0) {
      sql += ' LIMIT ?';
      params.push(limit);
    }

    const rows = db.prepare(sql).all(...params);
    return sendJson(res, 200, { posts: rows.map(formatPostRow) });
  }

  // GET /api/posts/:slug
  if (req.method === 'GET' && pathname.startsWith('/api/posts/')) {
    const slug = decodeURIComponent(pathname.replace('/api/posts/', ''));
    const row = db.prepare('SELECT * FROM posts WHERE slug = ? AND is_published = 1').get(slug);
    if (!row) {
      return sendJson(res, 404, { error: '找不到這篇文章' });
    }

    const post = formatPostRow(row);
    const relatedRows = db.prepare(`
      SELECT * FROM posts
      WHERE category_slug = ? AND slug != ? AND is_published = 1
      ORDER BY published_at DESC
      LIMIT 2
    `).all(post.categorySlug, post.slug);

    return sendJson(res, 200, {
      post,
      related: relatedRows.map(formatPostRow)
    });
  }

  // POST /api/posts (新增美食文章到 SQLite)
  if (req.method === 'POST' && pathname === '/api/posts') {
    try {
      const body = await readJsonBody(req);
      const { title, categorySlug, excerpt, content, tags, location, priceRange, highlight } = body;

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
      const tagsArray = Array.isArray(tags) ? tags : [];

      const result = db.prepare(`
        INSERT INTO posts (slug, title, category_slug, tags, location, price_range, published_at, excerpt, highlight, content)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        JSON.stringify(contentArray)
      );

      const created = db.prepare('SELECT * FROM posts WHERE id = ?').get(result.lastInsertRowid);
      return sendJson(res, 201, { post: formatPostRow(created) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '新增文章失敗' });
    }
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
  '.svg': 'image/svg+xml'
};

function serveStatic(res, pathname) {
  const targetPath = pathname === '/' ? '/index.html' : pathname;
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
  console.log(`  手機端（同 Wi-Fi）：http://${lanIp}:${PORT}`);
});
