const mongoose = require('mongoose');

const onlyEmail = process.argv[2] || '';
const PLACEHOLDER_PHOTO = /^photos\/[0-9a-f]{24}\/[0-9a-f-]{36}\.png$/;
const PLACEHOLDER_AVATAR = /^avatars\/[0-9a-f]{24}\/[0-9a-f-]{36}\.png$/;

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
  const pending = [];
  for (const user of users) {
    const profile = await db.collection('profiles').findOne({ owner: user._id });
    if (!profile) continue;
    const photos = await db
      .collection('photos')
      .find({ owner: profile._id })
      .sort({ isProfile: -1, createdAt: 1, _id: 1 })
      .toArray();
    const placeholderPhotos = photos
      .filter((photo) => PLACEHOLDER_PHOTO.test(photo.media?.key ?? ''))
      .map((photo) => ({
        photoId: String(photo._id),
        key: photo.media.key,
        isProfile: Boolean(photo.isProfile),
        isPrivate: Boolean(photo.isPrivate),
      }));
    const members = profile.members || [];
    const placeholderMembers = members.flatMap((member, index) =>
      PLACEHOLDER_AVATAR.test(member.avatar ?? '') ? [{ index, key: member.avatar, gender: member.gender ?? null }] : [],
    );
    if (placeholderPhotos.length === 0 && placeholderMembers.length === 0) continue;
    pending.push({
      email: user.email,
      profileId: String(profile._id),
      memberGenders: members.map((member) => member.gender ?? null),
      photos: placeholderPhotos,
      members: placeholderMembers,
    });
  }
  process.stdout.write(JSON.stringify(pending));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
