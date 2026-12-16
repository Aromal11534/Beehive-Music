FROM ghcr.io/lavalink-devs/lavalink:4.3.0-alpine

USER root
ARG YOUTUBE_PLUGIN_VERSION=7e11ffa8e378047f92cf6f61306be769d3bddb80
ARG YOUTUBE_PLUGIN_SHA256=47529702b4ea77fefc272ccfb2dfc698d42d0339fd0766505cd781adc0d3098a
RUN mkdir -p /opt/Lavalink/plugins \
    && wget -q \
      -O "/opt/Lavalink/plugins/youtube-plugin-${YOUTUBE_PLUGIN_VERSION}.jar" \
      "https://maven.lavalink.dev/snapshots/dev/lavalink/youtube/youtube-plugin/${YOUTUBE_PLUGIN_VERSION}/youtube-plugin-${YOUTUBE_PLUGIN_VERSION}.jar" \
    && echo "${YOUTUBE_PLUGIN_SHA256}  /opt/Lavalink/plugins/youtube-plugin-${YOUTUBE_PLUGIN_VERSION}.jar" | sha256sum -c - \
    && chown -R lavalink:lavalink /opt/Lavalink/plugins

USER lavalink
