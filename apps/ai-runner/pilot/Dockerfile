FROM node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node
FROM ollama/ollama@sha256:668c3d617fb5909328accbb74eb435e2fde5573a6b8227636c6d90fa0abf52b5
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ENV HOME=/tmp OLLAMA_MODELS=/tmp/models OLLAMA_NOPRUNE=1 OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_NUM_PARALLEL=1
USER 10001:10001
ENTRYPOINT ["node","/adapter.mjs"]
