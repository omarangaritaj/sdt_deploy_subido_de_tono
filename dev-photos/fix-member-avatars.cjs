const mongoose = require('mongoose');

const apply = process.argv[2] === 'apply';
const NEW_KEY = /^avatars\/[0-9a-f]{24}\/[0-9a-f-]{36}\.webp$/;

async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const manifests = await db.collection('seed_manifests').find({ collection: 'users' }).toArray();
  const ids = manifests.flatMap((manifest) => manifest.ids).map((id) => new mongoose.Types.ObjectId(id));
  const profiles = await db.collection('profiles').find({ owner: { $in: ids } }).toArray();
  const summary = { profiles: profiles.length, skipped: 0, changedProfiles: 0, changedMembers: 0 };
  for (const profile of profiles) {
    const photos = (profile.profilePhotos || []).filter((key) => NEW_KEY.test(key));
    const members = profile.members || [];
    if (photos.length === 0 || members.length === 0) {
      summary.skipped++;
      continue;
    }
    const set = {};
    members.forEach((member, index) => {
      const key = photos[index % photos.length];
      if (member.avatar !== key) {
        set[`members.${index}.avatar`] = key;
        summary.changedMembers++;
      }
    });
    if (Object.keys(set).length === 0) continue;
    summary.changedProfiles++;
    if (apply) await db.collection('profiles').updateOne({ _id: profile._id }, { $set: set });
  }
  process.stdout.write(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...summary }));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
