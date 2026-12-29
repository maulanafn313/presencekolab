<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use Symfony\Component\HttpFoundation\Response;

class RequestTelemetry
{
    public function handle(Request $request, Closure $next): Response
    {
        if (config('services.observability.url') && config('services.observability.key')) {
            preg_match('/^00-(?!0{32})([a-f0-9]{32})-(?!0{16})([a-f0-9]{16})-[a-f0-9]{2}$/D', $request->header('traceparent', ''), $incoming);
            $traceId = $incoming[1] ?? bin2hex(random_bytes(16));
            $spanId = bin2hex(random_bytes(8));
            $request->attributes->set('observability', [
                'traceId' => $traceId,
                'spanId' => $spanId,
                'parentSpanId' => $incoming[2] ?? null,
            ]);
            $request->attributes->set('observability_start', hrtime(true));
            $request->attributes->set('traceparent', "00-$traceId-$spanId-01");
        }

        return $next($request);
    }

    public function terminate(Request $request, Response $response): void
    {
        $context = $request->attributes->get('observability');
        if (! $context) {
            return;
        }

        $route = $request->route();
        $entry = $context + [
            'route' => $route && ! $route->isFallback ? '/'.ltrim($route->uri(), '/') : '(unmatched)',
            'method' => $request->getRealMethod(),
            'status' => $response->getStatusCode(),
            'durationMs' => (int) round((hrtime(true) - $request->attributes->get('observability_start')) / 1_000_000),
        ];

        try {
            Http::withToken(config('services.observability.key'))
                ->withoutRedirecting()
                ->connectTimeout(0.3)
                ->timeout(0.5)
                ->post(rtrim(config('services.observability.url'), '/').'/api/observability/ingest/presencekolab', $entry)
                ->throwUnlessStatus(204);
        } catch (\Throwable) {
            // Telemetry is best effort and must never change the application response.
        }
    }
}
