FROM alpine:3.24

# 定时任务由 supercronic 运行；setpriv 仅用于入口将 DAC_READ_SEARCH 作为 ambient capability 传给 UID/GID 1005。
RUN apk add --no-cache \
    postgresql18-client \
    rclone \
    openssl \
    tzdata \
    bash \
    curl \
    coreutils \
    tar \
    util-linux \
    supercronic

ENV TZ=Asia/Shanghai \
    HOME=/home/backup

# 容器进程使用 UID/GID 1005:1005，其中 UID 1005 映射 NAS 账号；只读附件卷通过 ambient DAC_READ_SEARCH 访问。
RUN addgroup -S -g 1005 backup && \
    adduser -S -D -H -u 1005 -G backup -h /home/backup -s /sbin/nologin backup && \
    mkdir -p /home/backup/.config/rclone /backups /restore-uploads /config/rclone && \
    chown -R backup:backup /home/backup /backups /restore-uploads && \
    chmod 700 /home/backup /backups

WORKDIR /scripts
COPY backup.sh restore.sh entrypoint.sh ./
RUN chmod 755 /scripts/backup.sh /scripts/restore.sh /scripts/entrypoint.sh

# entrypoint 以 root 启动后立即降权，supercronic 及备份/恢复脚本以 UID/GID 1005 运行。
ENTRYPOINT ["/scripts/entrypoint.sh"]
