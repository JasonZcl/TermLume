ARG API_VERSION=0.11.0
FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build
WORKDIR /source
COPY global.json NuGet.config ./
COPY vendor/packages/ vendor/packages/
COPY TermLume.Api/TermLume.Api.csproj TermLume.Api/
COPY TermLume.Shared/TermLume.Shared.csproj TermLume.Shared/
RUN dotnet restore TermLume.Api/TermLume.Api.csproj
COPY TermLume.Api/ TermLume.Api/
COPY TermLume.Shared/ TermLume.Shared/
# Refuse to label an older binary as a new release, even if build inputs are cached.
ARG API_VERSION
RUN dotnet publish TermLume.Api/TermLume.Api.csproj -c Release --no-restore --self-contained false -o /out \
    && grep -Fq "\"TermLume.Api/${API_VERSION}\"" /out/TermLume.Api.deps.json

# Keep this patch aligned with RuntimeFrameworkVersion; refresh OS layers when rebuilding.
FROM mcr.microsoft.com/dotnet/aspnet:11.0.1
WORKDIR /app
ARG API_VERSION
LABEL org.opencontainers.image.title="TermLume Workspace API" \
      org.opencontainers.image.version="${API_VERSION}" \
      org.opencontainers.image.description="ABP Framework workspace service with Aegis-IAM and PostgreSQL"
COPY --from=build /out .
ENV ASPNETCORE_URLS=http://+:8080
ENV ASPNETCORE_ENVIRONMENT=Production
EXPOSE 8080
USER $APP_UID
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD ["dotnet", "TermLume.Api.dll", "--health-check"]
ENTRYPOINT ["dotnet", "TermLume.Api.dll"]
CMD ["--settings", "/run/secrets/settings.json"]
