# PostgreSQL with a movable clock. The data folder is created at build time so that
# libfaketime is loaded into the server only. Loading it through the startup script crashes connections.
FROM postgres:17-alpine
RUN apk add --no-cache libfaketime \
 && ln -s "$(find / -name 'libfaketime.so.1' -not -path '/proc/*' | head -1)" /usr/local/lib/faketime.so \
 && mkdir /db /clock && chown postgres /db /clock
USER postgres
RUN initdb -D /db -U postgres -A trust -E UTF8 --no-sync >/dev/null \
 && echo 'create database app' | postgres --single -D /db postgres >/dev/null \
 && echo 'host all all all trust' >> /db/pg_hba.conf && echo '+0' > /clock/now
ENV TZ=UTC FAKETIME_TIMESTAMP_FILE=/clock/now FAKETIME_NO_CACHE=1 DONT_FAKE_MONOTONIC=1
# When /memory is mounted, the data is copied there first, so that a small database never waits for the disk.
ENTRYPOINT ["sh", "-c", "data=/db; if [ -d /memory ]; then cp -a /db /memory/ && data=/memory/db; fi; exec env LD_PRELOAD=/usr/local/lib/faketime.so postgres -D $data \"$@\"", "--"]
CMD ["-c", "listen_addresses=*", "-c", "fsync=off", "-c", "shared_buffers=64MB"]
