import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const siteConfig = readFileSync(new URL('../ops/nginx/ludora.conf', import.meta.url), 'utf8');
const appConfig = readFileSync(new URL('../ops/nginx/ludora-app.conf', import.meta.url), 'utf8');

describe('public Nginx canonical HTTPS configuration', () => {
  it('serves the application only on the canonical www HTTPS host', () => {
    expect(siteConfig).toMatch(/server_name www\.ludoradar\.mx;[\s\S]*include \/etc\/nginx\/snippets\/ludora-app\.conf;/);
    expect(siteConfig).toMatch(/include \/etc\/nginx\/snippets\/ludora-app\.conf;/);
    expect(siteConfig).toMatch(/ssl_certificate \/etc\/letsencrypt\/live\/ludoradar\.mx\/fullchain\.pem;/);
    expect(siteConfig).toMatch(/ssl_certificate_key \/etc\/letsencrypt\/live\/ludoradar\.mx\/privkey\.pem;/);
  });

  it('redirects apex, legacy, and HTTP requests to the equivalent canonical path', () => {
    expect(siteConfig).toMatch(/server_name ludoradar\.mx;/);
    expect(siteConfig).toMatch(/server_name ludora\.bobbycrimson\.com;/);
    expect(siteConfig).toMatch(/server_name ludoradar\.mx www\.ludoradar\.mx;/);
    expect(siteConfig.match(/return 301 https:\/\/www\.ludoradar\.mx\$request_uri;/g)).toHaveLength(4);
    expect(siteConfig).toMatch(/\/etc\/letsencrypt\/live\/ludora\.bobbycrimson\.com\/fullchain\.pem/);
  });

  it('preserves the legacy certificate webroot renewal challenge', () => {
    expect(siteConfig).toMatch(
      /server_name ludora\.bobbycrimson\.com;[\s\S]*location \^~ \/\.well-known\/acme-challenge\/[\s\S]*root \/var\/www\/html;[\s\S]*try_files \$uri =404;/,
    );
  });

  it('maps only the mainland China country code to 403 using the effective client address', () => {
    const geoIpConfig = readFileSync(new URL('../ops/nginx/ludora-geoip-http.conf', import.meta.url), 'utf8');
    const countryBlock = readFileSync(new URL('../ops/nginx/ludora-geoip-block.conf', import.meta.url), 'utf8');
    expect(geoIpConfig).toContain('$ludora_country_code default=ZZ source=$remote_addr country iso_code;');
    expect(geoIpConfig).toMatch(/map \$ludora_country_code \$ludora_block_country \{\s*default 0;\s*CN 1;\s*\}/);
    expect(countryBlock).toMatch(/if \(\$ludora_block_country\) \{\s*return 403;\s*\}/);
  });

  it('checks zone-specific Cloudflare credentials before the GeoIP rule on public HTTPS', () => {
    const httpsConfig = readFileSync(new URL('../ops/nginx/ludora-cloudflare-https.conf', import.meta.url), 'utf8');
    const httpConfig = readFileSync(new URL('../ops/nginx/ludora-cloudflare-http.conf', import.meta.url), 'utf8');
    const cloudflareInclude = 'include /etc/nginx/snippets/ludora-cloudflare-https.conf;';
    const servers = siteConfig.match(/^server \{[\s\S]*?^\}/gm) ?? [];
    const proxied = servers.filter((server) => server.includes(cloudflareInclude));

    expect(proxied.map((server) => server.match(/server_name ([^;]+);/)?.[1])).toEqual(['www.ludoradar.mx', 'ludoradar.mx']);
    for (const server of proxied) {
      expect(server).toContain('listen 443 ssl;');
      expect(server.indexOf(cloudflareInclude)).toBeLessThan(server.indexOf('include /etc/nginx/snippets/ludora-geoip-block.conf;'));
    }
    expect(httpsConfig).toContain('ssl_client_certificate /etc/nginx/ludora-cloudflare/client-ca.pem;');
    expect(httpsConfig).toContain('ssl_verify_client optional;');
    expect(httpsConfig).toContain('include /etc/nginx/ludora-cloudflare/realip.conf;');
    expect(httpsConfig).toContain('real_ip_header CF-Connecting-IP;');
    expect(httpsConfig).toMatch(/if \(\$ludora_unverified_cloudflare\) \{\s*return 403;\s*\}/);
    expect(httpConfig).toMatch(/geo \$realip_remote_addr \$ludora_cloudflare_peer \{\s*default 0;\s*include \/etc\/nginx\/ludora-cloudflare\/peers\.conf;\s*\}/);
    expect(httpConfig).toContain('map "$remote_addr,$realip_remote_addr" $ludora_cloudflare_missing_ip');
    expect(httpConfig).toMatch(/map "\$ludora_cloudflare_peer:\$ssl_client_verify:\$ludora_cloudflare_missing_ip" \$ludora_unverified_cloudflare \{\s*default 1;\s*~\^0: 0;\s*"1:SUCCESS:0" 0;\s*\}/);
  });

  it('uses the same Cloudflare IPv4 and IPv6 ranges for client IP replacement and peer authentication', () => {
    const realIp = readFileSync(new URL('../ops/nginx/ludora-cloudflare-realip.conf', import.meta.url), 'utf8');
    const peers = readFileSync(new URL('../ops/nginx/ludora-cloudflare-peers.conf', import.meta.url), 'utf8');
    const trustedRanges = Array.from(realIp.matchAll(/^set_real_ip_from (\S+);$/gm), ([, cidr]) => cidr);
    const peerRanges = Array.from(peers.matchAll(/^(\S+) 1;$/gm), ([, cidr]) => cidr);

    expect(trustedRanges.some((cidr) => cidr.includes('.'))).toBe(true);
    expect(trustedRanges.some((cidr) => cidr.includes(':'))).toBe(true);
    expect(trustedRanges.some((cidr) => cidr.endsWith('/0'))).toBe(false);
    expect(peerRanges.sort()).toEqual(trustedRanges.sort());
  });

  it('applies the country block to public hosts and retains the legacy ACME exception', () => {
    const countryBlockInclude = 'include /etc/nginx/snippets/ludora-geoip-block.conf;';
    const servers = siteConfig.match(/^server \{[\s\S]*?^\}/gm) ?? [];
    const publicServers = servers.filter((server) => !server.includes('server_name _;'));
    expect(publicServers).toHaveLength(5);
    expect(servers.filter((server) => server.includes(countryBlockInclude))).toEqual(publicServers);
    for (const server of publicServers) {
      const blockPosition = server.indexOf(countryBlockInclude);
      if (server.includes('return 301')) {
        expect(blockPosition).toBeLessThan(server.indexOf('return 301'));
      }
      if (server.includes('acme-challenge')) {
        expect(blockPosition).toBeGreaterThan(server.indexOf('location / {'));
      }
    }
  });

  it('returns 404 for unmatched HTTP and HTTPS hosts', () => {
    expect(siteConfig.match(/default_server/g)?.length).toBeGreaterThanOrEqual(4);
    expect(siteConfig.match(/server_name _;/g)).toHaveLength(2);
    expect(siteConfig.match(/return 404;/g)).toHaveLength(2);
  });

  it('serves only known client routes and returns real unknown-path 404s', () => {
    expect(appConfig).toMatch(/location = \/search/);
    expect(appConfig).toMatch(/location ~ \^\/browse\//);
    expect(appConfig).toMatch(/location = \/privacidad/);
    expect(appConfig).toMatch(/location = \/terminos/);
    expect(appConfig).toMatch(/add_header X-Robots-Tag "noindex, follow" always;/);
    expect(appConfig).toMatch(/location \/ \{\s*return 404;/);
  });

  it('serves generated robots and sitemap files directly', () => {
    expect(appConfig).toMatch(/location = \/robots\.txt/);
    expect(appConfig).toMatch(/location = \/sitemap\.xml/);
    expect(appConfig).toMatch(/try_files \$uri =404;/);
  });

  it('serves Discovery artwork from the published UI and returns 404 for missing files', () => {
    expect(appConfig).toContain('root /opt/ludora/ludora-ui/dist;');
    expect(appConfig).toMatch(
      /location \/discovery-tools\/ \{\s*try_files \$uri =404;\s*\}/,
    );
  });

  it('serves the canonical About HTML and redirects its trailing slash', () => {
    expect(appConfig).toMatch(
      /location = \/que-es-ludo-radar \{\s*try_files \$uri\.html =404;\s*add_header Cache-Control "no-cache, no-store, must-revalidate" always;\s*\}/,
    );
    expect(appConfig).toMatch(
      /location = \/que-es-ludo-radar\/ \{\s*return 301 \/que-es-ludo-radar\$is_args\$args;\s*\}/,
    );
  });

  it('serves generated content and resolves misses against the selected publication', () => {
    expect(appConfig).toContain('location ~ ^/(?:game|juegos-de-mesa|categorias|categoria)(?:/|$)');
    expect(appConfig).toContain('try_files $uri.html @published_route;');
    expect(appConfig).toContain('rewrite ^ /api/published-route break;');
    expect(appConfig).toContain('proxy_set_header X-Ludo-Route $request_uri;');
    expect(appConfig).toContain('proxy_pass http://127.0.0.1:4000;');
    expect(appConfig).not.toContain('@invalid_game_redirect');
    expect(appConfig).not.toContain('return 302 /;');
    expect(appConfig).not.toContain('/canonical-route');
    expect(appConfig).not.toContain('proxy_intercept_errors on;');
  });

  it('correlates proxy failures without logging request URLs or replacing normal access logs', () => {
    expect(appConfig.match(/include \/etc\/nginx\/snippets\/ludora-api-trace-location\.conf;/g)).toHaveLength(2);
    const locationConfig = readFileSync(new URL('../ops/nginx/ludora-api-trace-location.conf', import.meta.url), 'utf8');
    const httpConfig = readFileSync(new URL('../ops/nginx/ludora-api-trace-http.conf', import.meta.url), 'utf8');
    expect(locationConfig).toContain('proxy_set_header X-Ludora-Request-Id $request_id;');
    expect(locationConfig).toContain('proxy_hide_header X-Request-Id;');
    expect(locationConfig).toContain('add_header X-Request-Id $request_id always;');
    expect(locationConfig).toContain('access_log /var/log/nginx/access.log;');
    expect(locationConfig).toContain('ludora_api_failure if=$ludora_api_failed;');
    expect(httpConfig).toContain('log_format ludora_api_failure escape=json');
    expect(httpConfig).toContain('"requestId":"$request_id"');
    expect(httpConfig).toContain('"durationSeconds":$request_time');
    expect(httpConfig).not.toMatch(/\$(?:request_uri|request_body|query_string|args)\b/);
  });
});
