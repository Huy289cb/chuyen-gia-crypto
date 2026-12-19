/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
    ],
  },
  env: {
    APP_VERSION: require('./package.json').version,
  },
  // /api/* is served by app/api/[...path]/route.ts (server-side proxy that adds the nginx token).
};

module.exports = nextConfig;
