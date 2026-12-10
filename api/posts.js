const fs = require('node:fs');
const path = require('node:path');

module.exports = function handler(req, res) {
  const seedPath = path.join(process.cwd(), 'data', 'seed.json');
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf-8'));

  const { category = '', tag = '', q = '', limit = '' } = req.query || {};
  let results = [...seed.posts];

  if (category) {
    results = results.filter(p => p.categorySlug === category);
  }
  if (tag && tag !== '全部') {
    results = results.filter(p => p.tags.includes(tag));
  }
  if (q && q.trim() !== '') {
    const keyword = q.trim().toLowerCase();
    results = results.filter(p =>
      p.title.toLowerCase().includes(keyword) ||
      p.excerpt.toLowerCase().includes(keyword) ||
      (p.location || '').toLowerCase().includes(keyword) ||
      p.tags.some(t => t.toLowerCase().includes(keyword))
    );
  }

  results.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

  const limitNum = Number(limit);
  if (limitNum > 0) {
    results = results.slice(0, limitNum);
  }

  res.status(200).json({ posts: results });
};
