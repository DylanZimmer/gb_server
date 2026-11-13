# The backup container: copies the server's database and pack files on a schedule,
# keeps them in the gb_backups volume, and optionally uploads them with rclone
# (works with any S3-compatible store, Azure Blob, Backblaze, Google Cloud Storage, SFTP...).
FROM alpine:3.20

RUN apk add --no-cache sqlite rclone tzdata

COPY backup.sh /usr/local/bin/backup.sh
RUN chmod +x /usr/local/bin/backup.sh

ENTRYPOINT ["/usr/local/bin/backup.sh"]
