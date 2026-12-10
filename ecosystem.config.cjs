module.exports = {
  apps: [
    {
      name: "tele-support-bot",
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "300M",
      kill_timeout: 5000,
      time: true,
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
