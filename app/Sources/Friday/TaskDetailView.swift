import FridayKit
import SwiftUI

struct TaskDetailView: View {
    @Bindable var model: MainWindowModel
    let tab: MainTab
    let selection: TaskHandle?

    var body: some View {
        Group {
            switch model.detailContent(for: tab) {
            case .nothingSelected:
                Text(DetailText.selectPrompt).foregroundStyle(.secondary)
            case .progress:
                ProgressView()
            case .engineNotRunning:
                Text(MainWindowText.engineNotRunning)
            case .failure(let message):
                VStack(spacing: 10) {
                    Text(DetailText.loadFailedHeading)
                    Text(message).textSelection(.enabled)
                    Button(MainWindowText.retry) { model.retry() }
                }
            case .detail(let detail):
                DetailBody(detail: detail, actions: model.actions)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: selection) { await model.detail(for: tab).show(selection) }
    }
}

private struct DetailBody: View {
    let detail: TaskDetailDisplay
    let actions: ItemActions

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                section(DetailText.description) { Text(detail.description).textSelection(.enabled) }
                section(DetailText.notes) { Text(detail.notes).textSelection(.enabled) }
                if let parent = detail.parent {
                    section(DetailText.parent) { link(parent) }
                }
                if !detail.children.isEmpty {
                    section(DetailText.children) {
                        ForEach(Array(detail.children.enumerated()), id: \.offset) { link($0.element) }
                    }
                }
                section(DetailText.runs) { runs }
                section(DetailText.outwardActions) { outward }
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(detail.row.name).font(.title3.bold()).textSelection(.enabled)
            HStack(spacing: 6) {
                Text(detail.status)
                Text(detail.row.jobName)
                if let url = detail.row.refURL {
                    Link(detail.row.refText, destination: url)
                } else {
                    Text(detail.row.refText)
                }
                Text(detail.row.updatedText).foregroundStyle(.secondary)
            }
            ItemActionBar(row: detail.task, actions: actions)
            if let error = actions.error(for: detail.task.handle) {
                Label(error, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
        }
    }

    private func link(_ link: TaskLinkDisplay) -> some View {
        Text("\(link.name) (\(link.status))")
    }

    @ViewBuilder
    private var runs: some View {
        if detail.runs.isEmpty {
            Text(DetailText.noRuns).foregroundStyle(.secondary)
        } else {
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                ForEach(Array(detail.runs.enumerated()), id: \.offset) { _, run in
                    GridRow {
                        Text(run.host)
                        Text(run.started)
                        Text(run.ended)
                        Text(run.cost)
                        Text(run.outcome ?? "")
                        Text(run.jobVersion ?? "")
                    }
                }
            }
            .textSelection(.enabled)
            Text("\(DetailText.totalCost): \(detail.totalCost)").font(.callout)
        }
    }

    @ViewBuilder
    private var outward: some View {
        if detail.outwardActions.isEmpty {
            Text(DetailText.noActions).foregroundStyle(.secondary)
        } else {
            ForEach(Array(detail.outwardActions.enumerated()), id: \.offset) { _, record in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 12) {
                        Text(record.at)
                        Text(record.action)
                        Text(record.target)
                        Text(record.result)
                    }
                    if let reason = record.reason { Text(reason).foregroundStyle(.secondary) }
                    if let text = record.detail { Text(text).foregroundStyle(.secondary) }
                }
                .textSelection(.enabled)
            }
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.headline)
            content()
        }
    }
}
