const mongoose = require('mongoose');

const PLACEHOLDER_KEY = /\.png$/;

async function main() {
  const { profileId, photos = [], members = [] } = JSON.parse(process.argv[2]);
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const profileObjectId = new mongoose.Types.ObjectId(profileId);
  const now = new Date();
  const counts = { photos: 0, avatarKeys: 0, members: 0, assetsDeleted: 0 };
  const orphans = new Set();

  for (const { photoId, oldKey, newKey, isProfile } of photos) {
    const photo = await db
      .collection('photos')
      .findOne({ _id: new mongoose.Types.ObjectId(photoId), owner: profileObjectId, 'media.key': oldKey });
    if (!photo) continue;
    const oldThumbnail = photo.media.thumbnailKey;
    const dropThumbnail = typeof oldThumbnail === 'string' && PLACEHOLDER_KEY.test(oldThumbnail);
    const result = await db.collection('photos').updateOne(
      { _id: photo._id },
      {
        $set: { 'media.key': newKey, updatedAt: now },
        ...(dropThumbnail && { $unset: { 'media.thumbnailKey': '' } }),
      },
    );
    counts.photos += result.modifiedCount;
    orphans.add(oldKey);
    if (dropThumbnail) orphans.add(oldThumbnail);
    const avatar = await db.collection('profiles').updateOne(
      { _id: profileObjectId, $or: [{ avatarKey: oldKey }, ...(isProfile ? [{ avatarKey: null }, { avatarKey: { $exists: false } }] : [])] },
      { $set: { avatarKey: newKey } },
    );
    counts.avatarKeys += avatar.modifiedCount;
  }

  for (const { index, oldKey, newKey } of members) {
    const result = await db
      .collection('profiles')
      .updateOne({ _id: profileObjectId, [`members.${index}.avatar`]: oldKey }, { $set: { [`members.${index}.avatar`]: newKey } });
    counts.members += result.modifiedCount;
    orphans.add(oldKey);
  }

  if (orphans.size > 0) {
    const removed = await db
      .collection('media_assets')
      .deleteMany({ owner: profileObjectId, publicKey: { $in: [...orphans].filter((key) => PLACEHOLDER_KEY.test(key)) } });
    counts.assetsDeleted = removed.deletedCount;
  }

  process.stdout.write(JSON.stringify(counts));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
