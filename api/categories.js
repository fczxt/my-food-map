const fs = require('node:fs');
const path = require('node:path');

module.exports = function handler(req, res) {
  const seedPath = path.join(process.cwd(), 'data', 'seed.json');
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf-8'));

  const categories = seed.categories
    .map(cat => ({
      ...cat,
      postCount: seed.posts.filter(p => p.categorySlug === cat.slug).length
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder);

  res.status(200).json({ categories });
};
