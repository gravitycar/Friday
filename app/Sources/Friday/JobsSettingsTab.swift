import FridayKit
import SwiftUI

struct JobsSettingsTab: View {
    @Bindable var model: JobSettingsModel
    let retry: () -> Void

    var body: some View {
        switch model.jobs {
        case .loaded(let jobs):
            HSplitView {
                List(selection: $model.selection) {
                    ForEach(jobs, id: \.key) { job in
                        Text(job.name).tag(job.key)
                    }
                }
                .frame(minWidth: 170, maxWidth: 220)
                if let job = model.selectedJob {
                    JobSettingsForm(model: model, job: job)
                } else {
                    Spacer()
                }
            }
        default:
            SettingsStateView(state: model.jobs, retry: retry)
        }
    }
}
