const crypto = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const mongoose = require('mongoose');

const jwt = new JwtService();
const limit = Number(process.argv[2] || 0);
const onlyEmail = process.argv[3] || '';

async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const manifests = await db.collection('seed_manifests').find({ collection: 'users' }).toArray();
  const ids = manifests.flatMap((manifest) => manifest.ids).map((id) => new mongoose.Types.ObjectId(id));
  const filter = { _id: { $in: ids }, ...(onlyEmail && { email: onlyEmail }) };
  let users = await db.collection('users').find(filter).sort({ email: 1 }).toArray();
  if (limit > 0) users = users.slice(0, limit);
  const sessions = [];
  for (const user of users) {
    const profile = await db.collection('profiles').findOne({ owner: user._id });
    if (!profile) continue;
    const token = jwt.sign(
      {
        sub: String(user._id),
        email: user.email,
        roles: user.roles,
        jti: crypto.randomUUID(),
        family: crypto.randomUUID(),
        epoch: user.sessionEpoch ?? 0,
        tfa: user.isTwoFactorEnabled ? 'verified' : 'none',
        ageVerified: user.isAgeVerified ?? false,
        membershipTier: 'free',
      },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '30m' },
    );
    sessions.push({
      email: user.email,
      userId: String(user._id),
      profileId: String(profile._id),
      token,
      memberGenders: (profile.members || []).map((member) => member.gender),
      photoCount: Math.min(Math.max((profile.profilePhotos || []).length, 2), 4),
    });
  }
  process.stdout.write(JSON.stringify(sessions));
  await mongoose.disconnect();
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
