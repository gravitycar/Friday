import Foundation
import Observation

@MainActor
@Observable
public final class JobSettingsModel {
    public static let checkDelay: Duration = .milliseconds(400)

    public private(set) var jobs: Loadable<[JobView]> = .loading
    public var selection: JobKey?
    public private(set) var drafts: [JobFieldKey: FieldDraft] = [:]
    public private(set) var choiceErrors: [JobFieldKey: String] = [:]
    public private(set) var pendingChoices: Set<JobFieldKey> = []
    public private(set) var openError: String?

    @ObservationIgnored private let client: EngineClient
    @ObservationIgnored private let opener: any JobFolderOpening
    @ObservationIgnored private let sleep: RefreshLoop.Sleeper
    @ObservationIgnored private var checks: [JobFieldKey: Task<Void, Never>] = [:]
    @ObservationIgnored private var lastGeneration = 0
    @ObservationIgnored public var checkoutPath: @MainActor () -> String? = { nil }

    public init(
        client: EngineClient,
        opener: any JobFolderOpening = WorkspaceJobFolderOpener(),
        sleep: @escaping RefreshLoop.Sleeper = { try await Task.sleep(for: $0) }
    ) {
        self.client = client
        self.opener = opener
        self.sleep = sleep
    }

    public var selectedJob: JobView? {
        guard case .loaded(let views) = jobs, let selection else { return nil }
        return views.first { $0.key == selection }
    }

    public func refresh() async {
        let client = self.client
        let result = await Loadable.capture { try await client.call(Api.jobsList, EmptyParams()).jobs }
        if case .loading = result, case .loaded = jobs { return }
        jobs = result
        if case .loaded(let views) = result, selection == nil || !views.contains(where: { $0.key == selection }) {
            selection = views.first?.key
        }
    }

    public func text(for key: JobFieldKey) -> String {
        if let draft = drafts[key] { return draft.text }
        return FieldText.value(job(key.job)?.settings, key.field)
    }

    public func edit(_ key: JobFieldKey, text: String) {
        if text == FieldText.value(job(key.job)?.settings, key.field) {
            if drafts[key]?.state == .saving { return }
            checks[key]?.cancel()
            checks[key] = nil
            drafts[key] = nil
            return
        }
        checks[key]?.cancel()
        checks[key] = nil
        lastGeneration += 1
        let generation = lastGeneration
        drafts[key] = FieldDraft(text: text, state: .editing, generation: generation)
        let change: JobFieldChange
        do {
            change = try FieldText.jobChange(key, text: text)
        } catch {
            drafts[key]?.state = .refused(error.message)
            return
        }
        let client = self.client
        let sleep = self.sleep
        checks[key] = Task { [weak self] in
            do {
                try await sleep(Self.checkDelay)
            } catch {
                return
            }
            guard let self, self.isCurrent(key, generation) else { return }
            self.drafts[key]?.state = .checking
            let outcome: DraftState
            do {
                outcome = .accepted(nextRuns: try await client.call(Api.jobsCheckField, change).nextRuns)
            } catch is CancellationError {
                return
            } catch {
                outcome = .refused(SettingsText.message(for: error))
            }
            guard self.isCurrent(key, generation) else { return }
            self.drafts[key]?.state = outcome
        }
    }

    public func revert(_ key: JobFieldKey) {
        guard drafts[key]?.state != .saving else { return }
        checks[key]?.cancel()
        checks[key] = nil
        drafts[key] = nil
    }

    public func save(_ key: JobFieldKey) async {
        guard let draft = drafts[key], draft.state != .saving else { return }
        checks[key]?.cancel()
        checks[key] = nil
        let change: JobFieldChange
        do {
            change = try FieldText.jobChange(key, text: draft.text)
        } catch {
            drafts[key]?.state = .refused(error.message)
            return
        }
        drafts[key]?.state = .saving
        let generation = draft.generation
        let client = self.client
        do {
            let view = try await client.call(Api.jobsSetField, change)
            replace(view)
            if drafts[key]?.generation == generation { drafts[key] = nil }
        } catch {
            if drafts[key]?.generation == generation {
                drafts[key]?.state = .refused(SettingsText.message(for: error))
            }
        }
    }

    public func choose(_ change: JobFieldChange) async {
        let key = Self.key(of: change)
        choiceErrors[key] = nil
        pendingChoices.insert(key)
        let client = self.client
        do {
            replace(try await client.call(Api.jobsSetField, change))
        } catch {
            choiceErrors[key] = SettingsText.message(for: error)
        }
        pendingChoices.remove(key)
    }

    public func editPrompt(_ job: JobView) {
        openError = nil
        do {
            try verifyPaths(job)
            try opener.openInEditor(URL(fileURLWithPath: job.jobFile))
        } catch {
            openError = error.message
        }
    }

    public func showFolder(_ job: JobView) {
        openError = nil
        do {
            try verifyPaths(job)
            try opener.showInFinder(URL(fileURLWithPath: job.folder, isDirectory: true))
        } catch {
            openError = error.message
        }
    }

    public func clearDrafts() {
        for task in checks.values { task.cancel() }
        checks = [:]
        drafts = drafts.filter { $0.value.state == .saving }
        choiceErrors = [:]
        openError = nil
    }

    private func verifyPaths(_ job: JobView) throws(OpenFailure) {
        guard let checkout = checkoutPath() else {
            throw OpenFailure(message: SettingsText.checkoutUnknown)
        }
        let folder = Self.resolved(job.folder)
        let expected = Self.resolved(checkout).appendingPathComponent("jobs", isDirectory: true)
            .appendingPathComponent(job.key.rawValue, isDirectory: true)
        let file = Self.resolved(job.jobFile)
        guard folder.path == expected.path,
            file.path == folder.appendingPathComponent("job.md").path
        else {
            throw OpenFailure(message: SettingsText.outsideJobsFolder(job.key))
        }
    }

    private static func resolved(_ path: String) -> URL {
        URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
    }

    private func job(_ key: JobKey) -> JobView? {
        guard case .loaded(let views) = jobs else { return nil }
        return views.first { $0.key == key }
    }

    private func isCurrent(_ key: JobFieldKey, _ generation: Int) -> Bool {
        drafts[key]?.generation == generation
    }

    private func replace(_ view: JobView) {
        guard case .loaded(var views) = jobs, let index = views.firstIndex(where: { $0.key == view.key }) else {
            return
        }
        views[index] = view
        jobs = .loaded(views)
    }

    private static func key(of change: JobFieldChange) -> JobFieldKey {
        switch change {
        case .enabled(let job, _): return JobFieldKey(job: job, field: .enabled)
        case .mode(let job, _): return JobFieldKey(job: job, field: .mode)
        case .schedule(let job, _): return JobFieldKey(job: job, field: .schedule)
        case .timezone(let job, _): return JobFieldKey(job: job, field: .timezone)
        case .model(let job, _): return JobFieldKey(job: job, field: .model)
        case .budgetUsd(let job, _): return JobFieldKey(job: job, field: .budgetUsd)
        }
    }
}
