FROM node@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS node
# Resolve Debian's architecture-specific symlink before copying into Ubuntu.
RUN cp -L /usr/lib/*/libatomic.so.1 /tmp/libatomic.so.1
FROM ollama/ollama@sha256:668c3d617fb5909328accbb74eb435e2fde5573a6b8227636c6d90fa0abf52b5
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /tmp/libatomic.so.1 /usr/lib/libatomic.so.1
ENV HOME=/tmp OLLAMA_MODELS=/tmp/models OLLAMA_NOPRUNE=1 OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_NUM_PARALLEL=1
USER 10001:10001
RUN node --version
ENTRYPOINT ["node","/adapter.mjs"]
