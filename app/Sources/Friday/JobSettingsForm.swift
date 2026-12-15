import FridayKit
import SwiftUI

struct JobSettingsForm: View {
    let model: JobSettingsModel
    let job: JobView

    var body: some View {
        Form {
            if let problem = job.problem {
                Section {
                    let lines = JobDisplay.problemLines(problem)
                    ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                        if index == 0 {
                            Label(line, systemImage: "exclamationmark.triangle").textSelection(.enabled)
                        } else {
                            Text(line).textSelection(.enabled)
                        }
                    }
                }
            }
            Section {
                ForEach(job.editableFields, id: \.self) { field in
                    row(field)
                }
            }
            Section(runsTitle) {
                runsBody
            }
            Section {
                HStack {
                    Button(SettingsText.editPrompt) { model.editPrompt(job) }
                    Button(SettingsText.showJobFolder) { model.showFolder(job) }
                }
                if let error = model.openError {
                    Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                }
            }
        }
        .formStyle(.grouped)
    }

    private func key(_ field: JobField) -> JobFieldKey {
        JobFieldKey(job: job.key, field: field)
    }

    @ViewBuilder private func row(_ field: JobField) -> some View {
        let key = key(field)
        switch field {
        case .enabled:
            VStack(alignment: .leading, spacing: 4) {
                Picker(
                    JobDisplay.label(field),
                    selection: Binding<Bool?>(
                        get: { job.settings?.enabled },
                        set: { value in
                            guard let value else { return }
                            Task { await model.choose(.enabled(job.key, value)) }
                        })
                ) {
                    Text(SettingsText.on).tag(Optional(true))
                    Text(SettingsText.off).tag(Optional(false))
                }
                .pickerStyle(.segmented)
                .disabled(model.pendingChoices.contains(key))
                choiceError(key)
            }
        case .mode:
            VStack(alignment: .leading, spacing: 4) {
                Picker(
                    JobDisplay.label(field),
                    selection: Binding<JobMode?>(
                        get: { job.settings?.mode },
                        set: { value in
                            guard let value else { return }
                            Task { await model.choose(.mode(job.key, value)) }
                        })
                ) {
                    ForEach(JobMode.allCases, id: \.self) { mode in
                        Text(JobDisplay.modeLabel(mode)).tag(Optional(mode))
                    }
                }
                .pickerStyle(.segmented)
                .disabled(model.pendingChoices.contains(key))
                choiceError(key)
            }
        case .schedule, .timezone, .model, .budgetUsd:
            TextFieldRow(
                label: JobDisplay.label(field),
                text: model.text(for: key),
                draft: model.drafts[key],
                onEdit: { model.edit(key, text: $0) },
                onSave: { Task { await model.save(key) } },
                onRevert: { model.revert(key) })
        }
    }

    @ViewBuilder private func choiceError(_ key: JobFieldKey) -> some View {
        if let message = model.choiceErrors[key] {
            Text(message).font(.caption).foregroundStyle(.red).textSelection(.enabled)
        }
    }

    private var acceptedRuns: [Timestamp]? {
        let drafted = [JobField.schedule, .timezone].filter { model.drafts[key($0)] != nil }
        guard drafted.count == 1, case .accepted(let runs)? = model.drafts[key(drafted[0])]?.state else {
            return nil
        }
        return runs
    }

    private var runsTitle: String {
        acceptedRuns == nil ? SettingsText.nextRuns : SettingsText.nextRunsWithChange
    }

    @ViewBuilder private var runsBody: some View {
        if !job.editableFields.contains(.schedule) {
            Text(SettingsText.noSchedule).foregroundStyle(.secondary)
        } else {
            let runs = JobDisplay.runLines(acceptedRuns ?? job.nextRuns)
            if runs.isEmpty {
                Text(SettingsText.noUpcomingRuns).foregroundStyle(.secondary)
            } else {
                ForEach(Array(runs.enumerated()), id: \.offset) { _, line in
                    Text(line)
                }
            }
        }
    }
}
