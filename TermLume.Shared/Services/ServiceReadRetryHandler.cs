using System.Net;
using System.Net.Sockets;

namespace TermLume.Shared.Services;

internal sealed class ServiceReadRetryHandler(HttpMessageHandler innerHandler) : DelegatingHandler(innerHandler)
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        // Authorization codes and rotating refresh tokens are sent by POST and are never replayed here.
        if (request.Method != HttpMethod.Get || request.Content is not null)
            return await base.SendAsync(request, cancellationToken);

        try
        {
            var response = await base.SendAsync(request, cancellationToken);
            if (response.StatusCode is not (HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout))
                return response;
            response.Dispose();
        }
        catch (HttpRequestException error) when (
            error.HttpRequestError is HttpRequestError.ConnectionError or HttpRequestError.ResponseEnded ||
            error.HttpRequestError == HttpRequestError.SecureConnectionError && error.GetBaseException() is IOException or SocketException)
        {
            // A transport interruption during TLS may be retried with the same certificate policy.
        }

        await Task.Delay(TimeSpan.FromMilliseconds(250), cancellationToken);
        using var retry = new HttpRequestMessage(request.Method, request.RequestUri)
        {
            Version = request.Version,
            VersionPolicy = request.VersionPolicy
        };
        foreach (var header in request.Headers) retry.Headers.TryAddWithoutValidation(header.Key, header.Value);
        foreach (var option in request.Options) retry.Options.Set(new HttpRequestOptionsKey<object?>(option.Key), option.Value);
        return await base.SendAsync(retry, cancellationToken);
    }
}
