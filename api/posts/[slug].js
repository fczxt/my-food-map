const fs = require('node:fs');
const path = require('node:path');

module.exports = function handler(req, res) {
  const seedPath = path.join(process.cwd(), 'data', 'seed.json');
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf-8'));

  const { slug } = req.query || {};
  const post = seed.posts.find(p => p.slug === slug);

  if (!post) {
    res.status(404).json({ error: '找不到這篇文章' });
    return;
  }

  const related = seed.posts
    .filter(p => p.categorySlug === post.categorySlug && p.slug !== post.slug)
    .slice(0, 2);

  res.status(200).json({ post, related });
};
