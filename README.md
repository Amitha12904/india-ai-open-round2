# Tomato Live

## Run
npm install
ENABLE_EVAL=true WEBHOOK_SECRET=whsec_aiopen_r2_test node server.js

## Test
BASE_URL=http://localhost:3000 node simulator.js

## Deploy
Push to Vercel/Render. Set env: ENABLE_EVAL=true, WEBHOOK_SECRET, JWT_SECRET.
Deployment URL: <paste your URL here>