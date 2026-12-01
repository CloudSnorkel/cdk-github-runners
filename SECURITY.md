# Security

We care about security. This project was designed from day one to run your CI as securely as possible, and we try to keep it that way.

## How It Works

* **Ephemeral runners.** Every job gets a new runner that is registered for that one job and removed when it's done. A runner that fails or never gets a job is also removed from GitHub, and its instance, task, or build is stopped. Nothing a job does carries over to other jobs. ECS and Lambda are the exception, as they can run different jobs on the same instance or execution environment. See [job isolation](#job-isolation).
* **No GitHub API access.** Runners don't get the GitHub app private key or any GitHub token. Only the management functions can read the secrets in Secrets Manager. Jobs only get what GitHub itself gives every job, like `GITHUB_TOKEN`.
* **JIT tokens.** Runners are registered with [just-in-time configurations](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions#using-just-in-time-runners). A JIT config can only register one runner, which runs a single job and is then removed. On its way to the runner it passes through Step Functions and the provider (user data, build or task environment), where it could be intercepted. So it's encrypted with a KMS key that only the runner roles are granted, and only the runner itself decrypts it.
* **Signed webhooks.** The webhook URL is public, but every request is checked against the webhook secret before anything starts. You can also limit it to GitHub's webhook IPs, or to a VPC for GitHub Enterprise Server, with [`webhookAccess`](https://ghr.cloudsnorkel.com/api/GitHubRunnersProps#webhookAccess). The setup URL only works with a temporary token, which is cleared once setup is done.
* **Your account only.** Everything runs in your AWS account. Nothing is sent to us. Nothing is pulled from us.
* **Up-to-date images.** All runner images are built in your account and are rebuilt weekly by default to pick up security updates.
* **Secure by default.** Whenever possible, we pick the most secure option for you (e.g. IMDSv2). There is no need to tweak configurations to get a secure setup.
* **Scoped permissions.** Management functions only get the permissions they need to manage runners and avoid `*` permissions as much as possible. Runners get only the bare minimum of permissions they need to run jobs.
* **Compliance.** Further tightening like encryption with CMK, usually required by compliance standards, is possible with the [`Compliance`](https://ghr.cloudsnorkel.com/guide/compliance) class.

## Expected Behavior

These are by design and are not considered vulnerabilities:

* Anyone with read access to the AWS account can see runner details like names, labels, repositories, logs, and Step Functions task tokens. We consider anyone with access to the AWS account a CI operator.
* EC2 and MicroVM runners report back with a task token. Using one takes `states:SendTask*` permissions, which EC2 and MicroVM runner roles have. A stolen token can make us start an extra runner, or delay a job that hasn't started yet. It can't run code, read anything from a job, or stop a job that's already running.
* Admins, or anyone else allowed to use any KMS key in the account, can decrypt JIT configs.
* Anyone allowed to start SSM sessions or ECS Exec in the account can get a shell on running EC2, ECS, and Fargate runners. It's there for debugging.
* Jobs can use the provider's IAM role, security groups, and network access. All jobs on the same provider share them.
* Jobs can use `sudo` on every provider except Lambda and Lambda MicroVM. With Docker enabled, CodeBuild builds and ECS containers run privileged. On CodeBuild that only gives the job its own build. On ECS it gives the job the shared instance, see below.
* Any workflow that can use your runners can request any label, and so run on any provider. A workflow in a repository with no secrets of its own can still run on the provider whose role deploys to production. Labels are for choosing a provider, not for limiting access. To limit access, set `group` on providers and limit those [runner groups](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/managing-access-to-self-hosted-runners-using-groups) to specific repositories or workflows.
* Jobs on ECS and Lambda can affect other jobs on the same provider. See below.

## Job Isolation

Every job gets a new runner, but not every provider gives every job its own machine. EC2, CodeBuild, Fargate, and Lambda MicroVM run each job on its own instance, build, task, or MicroVM. ECS and Lambda can run different jobs on the same machine, so jobs that can run on the same ECS cluster or Lambda function should be treated as one trust boundary.

* **ECS** runs jobs as containers on a shared cluster of long-lived instances. With [`dockerInDocker`](https://ghr.cloudsnorkel.com/api/EcsRunnerProviderProps#dockerInDocker) enabled, which is the default for Linux, runner containers are privileged. A job running in a privileged container can take over the instance. From there it can access other jobs running on the same instance, and leave processes behind that affect jobs that run on it later. If you bring your own [`capacityProvider`](https://ghr.cloudsnorkel.com/api/EcsRunnerProviderProps#capacityProvider), its launch template must also require IMDSv2 with a hop limit of 1, or even unprivileged jobs can take the instance role.
* **Lambda** reuses execution environments between jobs. A job can leave processes behind that can access or affect later jobs running on the same function. We clear `/tmp` between jobs, which is the only writable filesystem available.

To keep jobs of different trust levels apart:

* Don't run untrusted code, like pull requests from forks of public repositories, on an ECS or Lambda provider that also runs jobs with access to secrets.
* Use separate providers for different trust levels, limited with runner groups as explained above. For ECS, give each provider its own cluster.
* Disable [`dockerInDocker`](https://ghr.cloudsnorkel.com/api/EcsRunnerProviderProps#dockerInDocker) on ECS if your jobs don't need Docker.
* If jobs of different trust levels must share a provider, use EC2, CodeBuild, or Fargate. EC2 and CodeBuild also support Docker.

All jobs running on the same provider, regardless of the type, share the provider's IAM role, security groups, network access, and anything granted to [`grantPrincipal`](https://ghr.cloudsnorkel.com/api/IRunnerProvider#grantPrincipal), so only grant what every job on the provider may use.

If you are using ECS or Lambda to maximize runner provisioning speed, you could also consider [warm runners](https://ghr.cloudsnorkel.com/guide/warm-runners).

## Reporting a Vulnerability

If you find something that this document says is not possible, or that is not implemented as described, please [report it privately](https://github.com/CloudSnorkel/cdk-github-runners/security/advisories/new) using GitHub's "Report a vulnerability" button. This creates a private draft security advisory that only maintainers can see. Please don't open a public issue for it. You can also email info@cloudsnorkel.com if you prefer.

For questions, suggestions, or anything here that doesn't make sense, open a [discussion](https://github.com/CloudSnorkel/cdk-github-runners/discussions).
