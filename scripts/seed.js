// Seed default actions (idempotent, never overwrites analyst customizations).
// --demo-roster additionally creates an example team with an illustrative roster (development/demo only;
// no match events are ever seeded).
import { buildConfig, loadDotEnv } from '../src/config.js';
import { connectMongo, initDatabase, seedDefaultActions } from '../src/repositories/db.js';

loadDotEnv();
const env = { ...process.env, AUTH_ENABLED: 'false', HOST: '127.0.0.1' }; // seeding needs no auth settings
const config = buildConfig(env);
const { client, db } = await connectMongo(config.mongodbUri);
try {
  await initDatabase(db);
  const inserted = await seedDefaultActions(db);
  console.log(`Default actions: ${inserted} inserted (existing actions left unchanged).`);
  if (process.argv.includes('--demo-roster')) {
    const teams = db.collection('teams');
    const name = 'Demo FC';
    let team = await teams.findOne({ name });
    if (!team) {
      const now = new Date();
      const r = await teams.insertOne({ name, shortName: 'DEMO', notes: 'Example team for development/demo', archivedAt: null, createdAt: now, updatedAt: now });
      team = { _id: r.insertedId };
      const names = ['Alex', 'Blake', 'Casey', 'Drew', 'Emery', 'Finley', 'Gray', 'Harper', 'Indy', 'Jordan', 'Kai'];
      await db.collection('players').insertMany(names.map((displayName, i) => ({ teamId: team._id, displayName, shirtNumber: i + 1, position: null, archivedAt: null, createdAt: now, updatedAt: now })));
      console.log(`Demo team "${name}" created with ${names.length} players.`);
    } else {
      console.log(`Demo team "${name}" already exists.`);
    }
  }
} finally {
  await client.close();
}
