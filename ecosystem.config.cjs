module.exports = {
  apps: [
    {
      name: "puzzle-multiplayer",
      script: "server/src/index.ts",
      interpreter: "./node_modules/.bin/tsx",
      cwd: __dirname,
      env: { NODE_ENV: "production", HOST: "127.0.0.1", PORT: "3005" },
    },
  ],
};
