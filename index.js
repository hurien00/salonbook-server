import 'dotenv/config';
import app, { connectToMongoDB } from './app.js';

const port = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectToMongoDB();
    app.listen(port, () => {
      console.log(`salon running on port ${port}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

if (!process.env.VERCEL) {
  void startServer();
}

export default app;
