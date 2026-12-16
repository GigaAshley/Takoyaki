# Takoyaki's relay: the stock relay server plus the isolation add-on and Takoyaki's
# fixed settings (docker/synapse/).
# Pinned: the add-on relies on how this version routes events to its checks.
# Re-run docker/synapse/test/run.sh before moving to another version.
FROM ghcr.io/element-hq/synapse:v1.160.0
COPY docker/synapse/takoyaki_reach.py docker/synapse/takoyaki-relay.yaml /takoyaki/
ENV PYTHONPATH=/takoyaki
CMD ["run", "--config-path", "/data/homeserver.yaml", "--config-path", "/takoyaki/takoyaki-relay.yaml"]
