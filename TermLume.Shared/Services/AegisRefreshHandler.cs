using System.Net;

namespace TermLume.Shared.Services;

// 只在持有认证互斥锁的刷新期间启用。DNS、连接和 TLS 握手都可能在发送表单前失败。
internal sealed class AegisRefreshHandler(HttpMessageHandler innerHandler) : DelegatingHandler(innerHandler)
{
    public Action? BeforeRefreshBody { get; set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (request.Method == HttpMethod.Post && BeforeRefreshBody is { } consume)
        {
            var form = request.Content ?? throw new InvalidOperationException("Missing refresh form.");
            request.Content = new RefreshContent(form, consume);
        }
        return base.SendAsync(request, cancellationToken);
    }

    private sealed class RefreshContent : HttpContent
    {
        private readonly HttpContent form;
        private readonly Action consume;

        public RefreshContent(HttpContent form, Action consume)
        {
            this.form = form;
            this.consume = consume;
            foreach (var header in form.Headers) Headers.TryAddWithoutValidation(header.Key, header.Value);
        }

        protected override bool TryComputeLength(out long length)
        {
            length = form.Headers.ContentLength ?? -1;
            return length >= 0;
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            SerializeToStreamAsync(stream, context, CancellationToken.None);

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken cancellationToken)
        {
            // 不解析或复制令牌。只有在旧凭据已从系统存储移除后才允许写出表单。
            await Task.Run(consume, cancellationToken).ConfigureAwait(false);
            await form.CopyToAsync(stream, context, cancellationToken).ConfigureAwait(false);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) form.Dispose();
            base.Dispose(disposing);
        }
    }
}
