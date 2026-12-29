FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl python3 xvfb xauth \
    libwebkit2gtk-4.1-0 libgtk-3-0 libglu1-mesa libegl1 libgl1 libgstreamer-plugins-base1.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/qube3d-slicer
COPY server.py profiles.py ./
# vera printer na Render-la PRINTER environment variable add pannunga
ARG PRINTER="Bambu Lab P1S 0.4 nozzle"
RUN curl -fL -o bs.AppImage https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.65/BambuStudio_ubuntu24.04-v02.09.02.65-20261208142859.AppImage \
    && chmod +x bs.AppImage && ./bs.AppImage --appimage-extract >/dev/null && rm bs.AppImage \
    && python3 profiles.py /opt/qube3d-slicer/squashfs-root /opt/qube3d-slicer/profiles "$PRINTER" \
    && chmod -R a+rX /opt/qube3d-slicer
USER nobody
ENV HOME=/tmp
CMD ["python3", "server.py"]
