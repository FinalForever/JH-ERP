FROM alpine:3.24

# 定时调度由 entrypoint 中的轻量 Cron 匹配循环管理；su-exec 用于入口脚本降权。
RUN apk add --no-cache \
    postgresql18-client \
    rclone \
    openssl \
    tzdata \
    bash \
    curl \
    coreutils \
    tar \
    python3 \
    su-exec

ENV TZ=Asia/Shanghai \
    HOME=/home/backup \
    BACKUP_UID=1011 \
    BACKUP_GID=1011

# 默认使用独立 UID/GID 1011；entrypoint 可按 .env 数字配置调整容器内账号，无需宿主机同名用户。
RUN addgroup -S -g 1011 backup && \
    adduser -S -D -H -u 1011 -G backup -h /home/backup -s /sbin/nologin backup && \
    mkdir -p /home/backup/.config/rclone /backups /restore-uploads /config/rclone && \
    chown -R backup:backup /home/backup /backups /restore-uploads && \
    chmod 700 /home/backup /backups

WORKDIR /scripts
COPY backup.sh restore.sh hmac-sha256.py entrypoint.sh cron-matcher.sh runtime-settings.sh backup-monitor.sh remote-cleanup.sh healthcheck.sh ./
RUN chmod 755 /scripts/backup.sh /scripts/restore.sh /scripts/hmac-sha256.py /scripts/entrypoint.sh /scripts/cron-matcher.sh /scripts/runtime-settings.sh /scripts/backup-monitor.sh /scripts/remote-cleanup.sh /scripts/healthcheck.sh

# 入口脚本以 root 初始化数字 UID/GID、目录权限和 rclone 私有配置，随后立即降权运行备份任务。
ENTRYPOINT ["/scripts/entrypoint.sh"]
