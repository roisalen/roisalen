afterAll(async () => {
  await require('../speaker-queue-store').flush();
  await require('../db').close();
});
