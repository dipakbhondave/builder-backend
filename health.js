// server/health.js
require('dotenv').config();
console.log('GOOGLE_API_KEY present?', !!process.env.GOOGLE_API_KEY);
console.log('PORT is', process.env.PORT || 4000);
