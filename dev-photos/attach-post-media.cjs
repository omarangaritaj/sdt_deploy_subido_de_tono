const mongoose = require('mongoose');

async function main() {
  const attachments = JSON.parse(process.argv[2]);
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const posts = mongoose.connection.db.collection('posts');
  let updated = 0;
  for (const { postId, media } of attachments) {
    const result = await posts.updateOne(
      { _id: new mongoose.Types.ObjectId(postId), deletedAt: null, 'media.0': { $exists: false } },
      { $set: { media, updatedAt: new Date() } },
    );
    updated += result.modifiedCount;
  }
  process.stdout.write(JSON.stringify({ updated }));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
