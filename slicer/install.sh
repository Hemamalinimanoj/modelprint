#!/bin/bash
# Ubuntu 24.04 VPS la:  sudo bash install.sh
set -e
D=/opt/qube3d-slicer
PRINTER="${PRINTER:-Bambu Lab P1S 0.4 nozzle}"
apt-get update
apt-get install -y curl python3 xvfb xauth libwebkit2gtk-4.1-0 libgtk-3-0 libglu1-mesa libegl1 libgl1 libgstreamer-plugins-base1.0-0 openssl
mkdir -p $D && cp "$(dirname "$0")"/server.py "$(dirname "$0")"/profiles.py $D/ && cd $D
curl -L -o bs.AppImage https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.65/BambuStudio_ubuntu24.04-v02.09.02.65-20261208142859.AppImage
chmod +x bs.AppImage && ./bs.AppImage --appimage-extract >/dev/null && rm bs.AppImage
python3 profiles.py $D/squashfs-root $D/profiles "$PRINTER"
id qube3d >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin qube3d
[ -f env ] || echo "SLICER_KEY=$(openssl rand -hex 24)" > env
chmod 600 env; chmod -R a+rX $D/squashfs-root $D/profiles $D/server.py
cat > /etc/systemd/system/qube3d-slicer.service <<UNIT
[Unit]
Description=Qube3D Bambu Studio slicer
After=network.target
[Service]
User=qube3d
EnvironmentFile=$D/env
ExecStart=/usr/bin/python3 $D/server.py
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now qube3d-slicer
echo; echo "Hostinger config.php la podunga:"
echo "  'slicer_url' => 'http://$(curl -s -4 ifconfig.me):8090',"
echo "  'slicer_key' => '$(cut -d= -f2 env)',"
