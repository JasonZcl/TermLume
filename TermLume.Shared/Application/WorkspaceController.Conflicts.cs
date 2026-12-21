using System.Text.Json;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    // A preview is bound to the exact queue and account generation, never to a client-supplied draft.
    private sealed record ConflictPreview(string Ticket, long Generation, long Revision, string?[] Queue);
    private ConflictPreview? conflictPreview;

    private static string ChangeTarget(WorkspaceChange change) => change.Operation switch
    {
        "saveGroup" => "group/" + change.Payload.GetProperty("name").GetString()!.Trim(),
        "preferences" => "preferences",
        "saveSnippet" or "deleteSnippet" => "snippet/" + (change.NewId ?? change.Payload.GetProperty("id").GetString()),
        _ => "host/" + (change.NewId ?? change.Payload.GetProperty("id").GetString())
    };

    // Only a reviewed selection can be rebased. An ordinary retry uses the original
    // expected revision and operation IDs, including after a lost server response.
    private void ReplacePendingChanges(WorkspaceSnapshot latest, List<WorkspaceChange> chosen, long generation)
    {
        var keep = chosen.Select(ChangeTarget).ToHashSet(StringComparer.Ordinal);
        var discardedKeys = outbox!.Pending.Where(item => item.Operation == "saveHost" && !keep.Contains(ChangeTarget(item)))
            .Select(item => item.NewId ?? item.Payload.GetProperty("id").GetString()!).ToHashSet();
        var before = (outbox.Confirmed, outbox.Pending, outbox.LocalKeys, outbox.Conflict);
        outbox.Confirmed = latest;
        outbox.Pending = chosen;
        outbox.LocalKeys = before.LocalKeys.Where(pair => !discardedKeys.Contains(pair.Key)).ToDictionary();
        outbox.Conflict = false;
        try { outbox.Save(); }
        catch
        {
            (outbox.Confirmed, outbox.Pending, outbox.LocalKeys, outbox.Conflict) = before;
            throw;
        }
        conflictPreview = null;
        foreach (var item in workspace.Hosts.Where(item => discardedKeys.Contains(item.Id))) item.PrivateKeyPath = "";
        synchronizationAvailable = true;
        synchronizationError = null;
        SaveDraft(generation);
    }

    private async Task<object> ReviewConflictsAsync(JsonElement payload, long generation)
    {
        await workspaceGate.WaitAsync(accountCancellation.Token);
        try
        {
            RequireAuthenticationGeneration(generation);
            if (outbox is not { Conflict: true, Pending.Count: > 0 }) throw new WorkspaceConflictException();
            var latest = await synchronization.ReadAsync(accountCancellation.Token);
            RequireAuthenticationGeneration(generation);
            var targets = outbox.Pending.GroupBy(ChangeTarget).ToDictionary(group => group.Key, group => group.ToArray());
            var action = payload.GetProperty("action").GetString();
            if (action == "preview")
            {
                conflictPreview = new(Guid.NewGuid().ToString("N"), generation, latest.Revision, outbox.Pending.Select(item => item.OperationId).ToArray());
                return new
                {
                    conflictPreview.Ticket, latest.Revision, baseRevision = outbox.Confirmed.Revision,
                    baseline = WorkspaceChanges.Portable(outbox.Confirmed.Workspace),
                    remote = WorkspaceChanges.Portable(latest.Workspace),
                    local = WorkspaceChanges.Portable(outbox.Draft()),
                    targets = targets.Select(pair => new
                    {
                        key = pair.Key,
                        operations = pair.Value.Select(item => item.Operation),
                        allowed = latest.Context?.CanWrite != false || pair.Value.All(item => item.Operation is "favorite" or "connected" or "preferences")
                    })
                };
            }
            if (action != "apply" || conflictPreview is not { } preview || generation != preview.Generation ||
                payload.GetProperty("ticket").GetString() != preview.Ticket || latest.Revision != preview.Revision ||
                !preview.Queue.SequenceEqual(outbox.Pending.Select(item => item.OperationId)))
                throw new WorkspaceConflictException();
            var selection = payload.GetProperty("keep").EnumerateArray().Select(item => item.GetString() ?? "").ToArray();
            var keep = selection.ToHashSet(StringComparer.Ordinal);
            if (keep.Count != selection.Length || keep.Any(key => !targets.ContainsKey(key))) throw new WorkspaceConflictException();
            var chosen = outbox.Pending.Where(change => keep.Contains(ChangeTarget(change))).ToList();
            if (latest.Context is { CanWrite: false } && chosen.Any(item => item.Operation is not ("favorite" or "connected" or "preferences")))
                throw new WorkspacePermissionException();

            // Replay a record's dependent edits in their original order; validate the entire selection before saving.
            var candidate = new WorkspaceOutbox { Confirmed = latest, Pending = chosen };
            try { candidate.Draft(); }
            catch (Exception error) when (error is InvalidDataException or KeyNotFoundException)
            { throw new InvalidDataException("选中的修改无法应用。请检查已删除或重复的记录，导出草稿后再选择。"); }
            ReplacePendingChanges(latest, chosen, generation);
            await DrainOutboxAsync(generation);
            host.Send(new { type = "workspaceChanged", workspace });
            return workspace;
        }
        finally { workspaceGate.Release(); }
    }
}
