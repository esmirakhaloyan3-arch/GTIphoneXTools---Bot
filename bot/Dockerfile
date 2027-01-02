# Build the CPU-only Whisper CLI separately so build tools do not ship in runtime.
FROM node:22-bookworm AS whisper-build
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp.git /src/whisper.cpp \
 && cmake -S /src/whisper.cpp -B /src/whisper.cpp/build \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_BUILD_SERVER=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_STATIC=ON \
 && cmake --build /src/whisper.cpp/build --config Release --parallel 2 --target whisper-cli

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    WHISPER_CPP_BIN=/usr/local/bin/whisper-cli \
    WHISPER_MODEL_PATH=/opt/models/ggml-small-q5_1.bin \
    PIPER_BIN=/usr/local/bin/piper \
    PIPER_MODEL_PATH=/opt/models/ru_RU-ruslan-medium.onnx \
    FFMPEG_BIN=/usr/bin/ffmpeg \
    INTERVIEW_STT_THREADS=2
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl ffmpeg libgomp1 libstdc++6 python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper-build /src/whisper.cpp/build/bin/whisper-cli /usr/local/bin/whisper-cli
RUN pip3 install --break-system-packages --no-cache-dir "piper-tts==1.9.3"
RUN mkdir -p /opt/models \
 && curl -fL --retry 4 --retry-delay 2 -o /opt/models/ggml-small-q5_1.bin \
      https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin \
 && echo "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb  /opt/models/ggml-small-q5_1.bin" | sha256sum -c - \
 && curl -fL --retry 4 --retry-delay 2 -o /opt/models/ru_RU-ruslan-medium.onnx \
      https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx \
 && echo "6dc14778060ebe7ffb56e7270fb05e53  /opt/models/ru_RU-ruslan-medium.onnx" | md5sum -c - \
 && curl -fL --retry 4 --retry-delay 2 -o /opt/models/ru_RU-ruslan-medium.onnx.json \
      https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx.json
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["npm", "start"]
