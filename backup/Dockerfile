FROM alpine:3.24

# v2.1.54：定时任务改用 supercronic（可在非 root 下运行），su-exec 用于入口脚本降权。
RUN apk add --no-cache \
    postgresql18-client \
    rclone \
    openssl \
    tzdata \
    bash \
    curl \
    coreutils \
    tar \
    su-exec \
    supercronic

ENV TZ=Asia/Shanghai \
    HOME=/home/backup

# 与 app 容器相同的 UID/GID 1001：可直接读取 app 写入的附件，备份文件也归同一非 root 用户。
RUN addgroup -S -g 1001 backup && \
    adduser -S -D -H -u 1001 -G backup -h /home/backup -s /sbin/nologin backup && \
    mkdir -p /home/backup/.config/rclone /backups /restore-uploads /config/rclone && \
    chown -R backup:backup /home/backup /backups /restore-uploads && \
    chmod 700 /home/backup /backups

WORKDIR /scripts
COPY backup.sh restore.sh entrypoint.sh cron-matcher.sh runtime-settings.sh backup-monitor.sh remote-cleanup.sh healthcheck.sh ./
RUN chmod 755 /scripts/backup.sh /scripts/restore.sh /scripts/entrypoint.sh /scripts/cron-matcher.sh /scripts/runtime-settings.sh /scripts/backup-monitor.sh /scripts/remote-cleanup.sh /scripts/healthcheck.sh

# 入口脚本以 root 启动，只做目录归属修正和 rclone 配置复制，随后立即以 backup 用户（UID 1001）运行 supercronic。
ENTRYPOINT ["/scripts/entrypoint.sh"]
