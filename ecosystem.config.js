module.exports = {
  apps: [{
    name: "novedia-web",
    script: "src/server.js",
    cwd: "/root/novedia-web",
    env: { NODE_ENV: "production", PORT: 3000 },
    max_memory_restart: "300M",
    kill_timeout: 5000,
    autorestart: true
  }]
};
