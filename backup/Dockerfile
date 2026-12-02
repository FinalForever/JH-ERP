FROM alpine:3.24

RUN apk add --no-cache \
    postgresql18-client \
    rclone \
    openssl \
    tzdata \
    bash \
    curl \
    coreutils \
    tar

ENV TZ=Asia/Shanghai

WORKDIR /scripts
COPY backup.sh restore.sh ./
RUN chmod +x /scripts/backup.sh /scripts/restore.sh && \
    mkdir -p /backups /config/rclone

CMD ["/bin/sh", "-c", "echo \"${BACKUP_CRON:-0 3 * * *} /scripts/backup.sh >> /proc/1/fd/1 2>&1\" > /etc/crontabs/root && echo \"[Backup] 定时加密备份服务已启动，计划: ${BACKUP_CRON:-0 3 * * *}\" && crond -f -l 2"]
