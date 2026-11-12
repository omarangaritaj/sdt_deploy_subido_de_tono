const mongoose = require('mongoose');

const onlyEmail = process.argv[2] || '';

async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const manifests = await db.collection('seed_manifests').find({ collection: 'users' }).toArray();
  const ids = manifests.flatMap((manifest) => manifest.ids).map((id) => new mongoose.Types.ObjectId(id));
  const users = await db
    .collection('users')
    .find({ _id: { $in: ids }, ...(onlyEmail && { email: onlyEmail }) })
    .sort({ email: 1 })
    .toArray();
  const authors = [];
  for (const user of users) {
    const profile = await db.collection('profiles').findOne({ owner: user._id });
    if (!profile) continue;
    const posts = await db
      .collection('posts')
      .find({ author: profile._id, deletedAt: null, 'media.0': { $exists: false } })
      .sort({ createdAt: 1 })
      .project({ _id: 1 })
      .toArray();
    if (posts.length === 0) continue;
    authors.push({ email: user.email, postIds: posts.map((post) => String(post._id)) });
  }
  process.stdout.write(JSON.stringify(authors));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
