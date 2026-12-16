# Takoyaki's relay: the stock relay server plus the isolation add-on and Takoyaki's
# fixed settings (docker/synapse/).
FROM ghcr.io/element-hq/synapse:latest
COPY docker/synapse/takoyaki_reach.py docker/synapse/takoyaki-relay.yaml /takoyaki/
ENV PYTHONPATH=/takoyaki
CMD ["run", "--config-path", "/data/homeserver.yaml", "--config-path", "/takoyaki/takoyaki-relay.yaml"]
