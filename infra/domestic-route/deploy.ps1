<#
.SYNOPSIS
  국내 요청 경로 함수(AWS Lambda, 서울)와 비용 안전장치를 만들거나 고친다. 다시 돌려도 된다(있으면 고친다).

.DESCRIPTION
  만드는 것: 함수 domestic-route(+ 함수 주소, 예약 동시 실행 6, 로그 7일), 자동 차단 함수 domestic-route-stop,
  호출 수 경보(1시간 300회 초과 → 자동 차단 + 메일), 비밀 불일치 경보(5분에 1회 이상 → 메일), 메일 주제.
  결정: notes/decisions/2026-11-29-전자도서관-서울중계-설계-결정카드.md (카드 1·2·5)

  먼저: AWS CLI v2를 설치하고 `aws login`으로 프로젝트 계정에 로그인한다(오래 사는 키를 PC에 두지 않는다).

.EXAMPLE
  .\deploy.ps1 -AlertEmail you@example.com
  .\deploy.ps1 -AlertEmail you@example.com -Resume   # 자동 차단 뒤 다시 켜기만
#>
param(
  [Parameter(Mandatory = $true)] [string] $AlertEmail,
  [string] $Region = 'ap-northeast-2',
  [string] $Profile = '',
  [switch] $Resume
)

$ErrorActionPreference = 'Stop'
$Name = 'domestic-route'
$StopName = 'domestic-route-stop'
$ReservedConcurrency = 6      # 앱 사용자 검색 스레드 5 + 주간 계약 확인 1
$InvocationsPerHourLimit = 300
$LogRetentionDays = 7
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Work = Join-Path ([System.IO.Path]::GetTempPath()) ("domestic-route-" + [guid]::NewGuid())
$clipboardUsed = $false
New-Item -ItemType Directory -Path $Work | Out-Null

# aws 호출: 실패하면 멈춘다. JSON 출력은 객체로 돌려준다
function Invoke-Aws {
  $argv = @($args) + @('--region', $Region, '--output', 'json')
  if ($Profile) { $argv += @('--profile', $Profile) }
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'   # PowerShell 5.1은 네이티브 명령의 stderr를 오류로 바꾼다
  $out = & aws @argv 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  if ($code -ne 0) { throw "aws $($args -join ' ') 실패: $($out | Out-String)" }
  $text = ($out | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Out-String).Trim()
  if ($text) { return $text | ConvertFrom-Json }
}

# 있으면 $true(없음 오류만 $false로 바꾸고 나머지는 던진다)
function Test-Aws {
  try { Invoke-Aws @args | Out-Null; return $true }
  catch { if ($_.Exception.Message -match 'NotFound|does not exist|cannot be found') { return $false }; throw }
}

# 지금 경보 상태와 예약 동시 실행(없으면 $null). 필요한 값만 받는다(--query)
function Get-AlarmState { Invoke-Aws cloudwatch describe-alarms --alarm-names "$Name-invocations" --query 'MetricAlarms[0].StateValue' }
function Get-Reserved { Invoke-Aws lambda get-function-concurrency --function-name $Name --query 'ReservedConcurrentExecutions' }

# 경보가 ALARM인데 예약이 0이 아니면(차단 함수 실패, 다시 켜기·배포와 겹침) 직접 0으로 막는다.
# 경보 동작은 상태가 바뀔 때만 실행되므로, 이 상태로 두면 호출이 계속 넘쳐도 다시 차단되지 않는다
function Confirm-Guard {
  $state = Get-AlarmState
  $now = Get-Reserved
  if ($state -eq 'ALARM' -and $now -ne 0) {
    Invoke-Aws lambda put-function-concurrency --function-name $Name --reserved-concurrent-executions 0 | Out-Null
    Write-Warning "경보 ALARM인데 예약이 $now 였다 → 직접 0으로 막음($StopName 로그 확인). 원인을 확인한 뒤 -Resume"
  }
  return @{ State = $state; Reserved = (Get-Reserved) }
}

function Write-Json($path, $value) {
  $json = $value | ConvertTo-Json -Depth 10 -Compress
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
  return "file://$path"
}

try {
  $account = (Invoke-Aws sts get-caller-identity).Account
  Write-Host "계정 $account, 리전 $Region"

  if ($Resume) {
    # 경보가 OK일 때만 켠다(ALARM·INSUFFICIENT_DATA·경보 없음이면 켜지 않음 — 경보가 없거나 판정 전이면 차단이 걸린다는 보장이 없다).
    # 차단 중에는 요청이 조절돼 호출 수에 안 잡혀 경보가 저절로 OK가 된다. 다만 데이터가 비면 앞의 값을 더 오래 볼 수 있어 시간은 장담하지 않는다.
    # 경보를 손으로 OK로 바꾸지 않는다 — 그 명령이 중간에 실패하면(로그인 만료 등) "ALARM인데 예약 6"이 남아 다시 차단되지 않는다
    $state = Get-AlarmState
    if ($state -ne 'OK') {
      Write-Warning "경보가 OK가 아니다($state) — 켜지 않는다. aws cloudwatch describe-alarms --alarm-names $Name-invocations 로 OK가 된 것을 본 뒤 다시 -Resume"
      return
    }
    Invoke-Aws lambda put-function-concurrency --function-name $Name --reserved-concurrent-executions $ReservedConcurrency | Out-Null
    # 올리는 사이 경보가 다시 울렸으면 여기서 0으로. 확인 자체가 실패하면(로그인 만료·네트워크) 0으로 되돌린다 — 확인 못 한 6을 남기지 않는다
    try {
      $check = Confirm-Guard
    } catch {
      try {
        Invoke-Aws lambda put-function-concurrency --function-name $Name --reserved-concurrent-executions 0 | Out-Null
        Write-Warning '켠 뒤 경보를 확인하지 못해 다시 0으로 막았다. 로그인을 확인하고 다시 -Resume'
      } catch {
        Write-Warning "켠 뒤 확인도, 0으로 되돌리기도 실패했다 — 콘솔에서 Lambda $Name → 구성 → 동시성 → 예약 0으로 직접 막는다"
      }
      throw
    }
    Write-Host "경보 $($check.State), 예약 동시 실행 $($check.Reserved)"
    return
  }

  # 0. 예약할 자리: 미예약 용량은 예약 뒤에도 100 이상 남아야 한다(Lambda 문서). 다른 함수의 예약까지 빠진 값이라
  #    총한도가 아니라 이것으로 본다. 다시 배포할 때는 이 함수가 이미 가진 예약을 돌려받는 셈으로 더한다. 모자라면 아무것도 만들기 전에 멈춘다
  $exists = Test-Aws lambda get-function --function-name $Name
  $unreserved = (Invoke-Aws lambda get-account-settings).AccountLimit.UnreservedConcurrentExecutions
  $mine = if ($exists) { [int](Get-Reserved) } else { 0 }
  if (($unreserved + $mine - $ReservedConcurrency) -lt 100) {
    throw "미예약 동시 실행 $unreserved(이 함수 예약 $mine) — 예약 $ReservedConcurrency 를 걸면 100 아래로 내려간다. 다른 함수의 예약을 줄이거나 Service Quotas에서 한도를 올린 뒤 다시 돌린다"
  }

  # 1. 허용 출처
  $origins = Get-Content (Join-Path $Here 'allowed-origins.txt') -Encoding UTF8 |
    ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') }
  if ($origins.Count -eq 0) { throw 'allowed-origins.txt가 비어 있다' }
  Write-Host "허용 출처 $($origins.Count)곳"

  # 2. 공유 비밀: 함수가 있으면 비워 두어 지금 값을 유지, 없으면 새로 만든다
  $secure = Read-Host -AsSecureString "공유 비밀(비우면 $(if ($exists) { '지금 값 유지' } else { '새로 만듦' }))"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $key = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if (-not $key) {
    if ($exists) {
      $key = (Invoke-Aws lambda get-function-configuration --function-name $Name).Environment.Variables.ROUTE_KEY
    } else {
      $bytes = New-Object byte[] 32
      [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
      $key = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
      Set-Clipboard -Value $key
      $clipboardUsed = $true
      Write-Host '새 비밀을 클립보드에 복사했다(화면에는 출력하지 않음)'
      Read-Host '서버 .env의 DOMESTIC_ROUTE_KEY에 붙여 넣고 저장했으면 Enter(클립보드를 비운다)' | Out-Null
      Set-Clipboard -Value ' '
      $clipboardUsed = $false
    }
  }
  if ($key.Length -lt 24) { throw '비밀은 24자 이상이어야 한다' }

  # 3. 코드 묶음(src 안의 파일이 묶음 맨 위에 와야 index.handler를 찾는다)
  $zip = Join-Path $Work 'function.zip'
  Compress-Archive -Path (Join-Path $Here 'src\*') -DestinationPath $zip -Force

  # 4. 역할
  $trust = Write-Json (Join-Path $Work 'trust.json') @{
    Version = '2012-10-17'
    Statement = @(@{ Effect = 'Allow'; Principal = @{ Service = 'lambda.amazonaws.com' }; Action = 'sts:AssumeRole' })
  }
  $createdRole = $false
  foreach ($role in @("$Name-role", "$StopName-role")) {
    if (-not (Test-Aws iam get-role --role-name $role)) {
      Invoke-Aws iam create-role --role-name $role --assume-role-policy-document $trust | Out-Null
      $createdRole = $true
    }
    Invoke-Aws iam attach-role-policy --role-name $role --policy-arn 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole' | Out-Null
  }
  $routeArn = "arn:aws:lambda:${Region}:${account}:function:$Name"
  $stopPolicy = Write-Json (Join-Path $Work 'stop-policy.json') @{
    Version = '2012-10-17'
    Statement = @(@{ Effect = 'Allow'; Action = 'lambda:PutFunctionConcurrency'; Resource = $routeArn })
  }
  Invoke-Aws iam put-role-policy --role-name "$StopName-role" --policy-name 'stop-route' --policy-document $stopPolicy | Out-Null
  if ($createdRole) { Write-Host '새 역할이 퍼지길 15초 기다림'; Start-Sleep -Seconds 15 }

  # 5. 함수 둘
  function Set-Function($fn, $handler, $timeout, $memory, $variables) {
    # 비밀이 든 파일이라 함수 설정에 쓰자마자 지운다(아래 finally와 별개로)
    $envPath = Join-Path $Work "$fn-env.json"
    $envFile = Write-Json $envPath @{ Variables = $variables }
    $roleArn = "arn:aws:iam::${account}:role/$fn-role"
    if (Test-Aws lambda get-function --function-name $fn) {
      Invoke-Aws lambda update-function-code --function-name $fn --zip-file "fileb://$zip" | Out-Null
      Invoke-Aws lambda wait function-updated-v2 --function-name $fn | Out-Null
      Invoke-Aws lambda update-function-configuration --function-name $fn --runtime nodejs26.x --handler $handler `
        --timeout $timeout --memory-size $memory --role $roleArn --environment $envFile | Out-Null
      Remove-Item -Force $envPath
      Invoke-Aws lambda wait function-updated-v2 --function-name $fn | Out-Null
    } else {
      # 새 역할은 퍼지는 데 시간이 걸린다 — "역할을 맡을 수 없음"일 때만 몇 번 다시 시도
      for ($attempt = 1; ; $attempt++) {
        try {
          Invoke-Aws lambda create-function --function-name $fn --runtime nodejs26.x --handler $handler --role $roleArn `
            --zip-file "fileb://$zip" --timeout $timeout --memory-size $memory --architectures x86_64 --environment $envFile | Out-Null
          break
        } catch {
          if ($attempt -ge 6 -or $_.Exception.Message -notmatch 'cannot be assumed') { throw }
          Write-Host "역할이 아직 안 퍼짐 — 5초 뒤 다시($attempt/5)"
          Start-Sleep -Seconds 5
        }
      }
      Remove-Item -Force $envPath
      Invoke-Aws lambda wait function-active-v2 --function-name $fn | Out-Null
    }
    # 로그 그룹을 먼저 만들어 보존 기간을 건다(기본은 무기한)
    $logGroup = "/aws/lambda/$fn"
    try { Invoke-Aws logs create-log-group --log-group-name $logGroup | Out-Null } catch { if ($_.Exception.Message -notmatch 'AlreadyExists') { throw } }
    Invoke-Aws logs put-retention-policy --log-group-name $logGroup --retention-in-days $LogRetentionDays | Out-Null
  }
  Set-Function $Name 'index.handler' 6 256 @{ ROUTE_KEY = $key; ALLOWED_ORIGINS = ($origins -join ',') }
  Set-Function $StopName 'stop-index.handler' 10 128 @{ TARGET_FUNCTION = $Name }
  # 자동 차단(예약 0) 중이거나 경보가 울린 상태면 다시 배포해도 풀지 않는다 — 풀면 경보가 ALARM인 채라 다시 넘쳐도 차단되지 않는다
  $current = Get-Reserved
  $alarmState = Get-AlarmState
  if ($current -eq 0 -or $alarmState -eq 'ALARM') {
    Write-Warning "자동 차단 중(예약 $current, 경보 $alarmState) — 풀지 않는다. 원인을 확인한 뒤 -Resume으로 다시 켠다"
  } else {
    Invoke-Aws lambda put-function-concurrency --function-name $Name --reserved-concurrent-executions $ReservedConcurrency | Out-Null
  }
  # 읽고 넣는 사이 경보가 울렸거나 차단 함수가 실패해 "ALARM인데 0 아님"이면 여기서 막는다
  Confirm-Guard | Out-Null
  Write-Host "함수 준비: $Name, $StopName"

  # 같은 이름의 권한이 "이미 있음"일 때만 넘어간다. 다른 충돌(작업 진행 중 등)은 잠깐 뒤 다시, 그래도 안 되면 멈춘다 —
  # 삼키면 권한 없이 배포가 성공으로 끝난다. 이미 있던 권한의 내용은 아래에서 따로 확인한다
  function Add-PermissionOnce($fn, $sid) {
    for ($attempt = 1; ; $attempt++) {
      try { Invoke-Aws lambda add-permission --function-name $fn --statement-id $sid @args | Out-Null; return }
      catch {
        if ($_.Exception.Message -match 'already exists') { return }
        if ($attempt -ge 5 -or $_.Exception.Message -notmatch 'ResourceConflict') { throw }
        Start-Sleep -Seconds 3
      }
    }
  }

  # 6. 메일 주제
  $topic = (Invoke-Aws sns create-topic --name "$Name-alerts").TopicArn
  $subscribed = (Invoke-Aws sns list-subscriptions-by-topic --topic-arn $topic).Subscriptions |
    Where-Object { $_.Endpoint -eq $AlertEmail }
  if (-not $subscribed) {
    Invoke-Aws sns subscribe --topic-arn $topic --protocol email --notification-endpoint $AlertEmail | Out-Null
    Write-Host "$AlertEmail 로 온 구독 확인 메일의 링크를 눌러야 알림이 온다"
  }

  # 7. 경보: 호출 수(→ 자동 차단 + 메일), 비밀 불일치(→ 메일). 경보는 1분마다 직전 창으로 평가된다
  $alarmArn = "arn:aws:cloudwatch:${Region}:${account}:alarm:$Name-invocations"
  $stopArn = "arn:aws:lambda:${Region}:${account}:function:$StopName"
  Add-PermissionOnce $StopName 'AlarmAction' --action lambda:InvokeFunction `
    --principal lambda.alarms.cloudwatch.amazonaws.com --source-account $account --source-arn $alarmArn
  Invoke-Aws cloudwatch put-metric-alarm --alarm-name "$Name-invocations" `
    --alarm-description "1시간 호출 $InvocationsPerHourLimit 회 초과 → $Name 예약 동시 실행 0(다시 켜기: deploy.ps1 -Resume)" `
    --namespace AWS/Lambda --metric-name Invocations --dimensions "Name=FunctionName,Value=$Name" `
    --statistic Sum --period 3600 --evaluation-periods 1 --threshold $InvocationsPerHourLimit `
    --comparison-operator GreaterThanThreshold --treat-missing-data notBreaching `
    --alarm-actions $stopArn $topic | Out-Null
  Invoke-Aws cloudwatch put-metric-alarm --alarm-name "$Name-forbidden" `
    --alarm-description "비밀 불일치로 거절한 요청이 있음 → 함수 주소가 샜을 수 있음(결정 카드 1: AWS_IAM 인증으로 바꿀지 검토)" `
    --namespace DomesticRoute --metric-name Forbidden --statistic Sum --period 300 --evaluation-periods 1 `
    --threshold 0 --comparison-operator GreaterThanThreshold --treat-missing-data notBreaching `
    --alarm-actions $topic | Out-Null
  # 자동 차단이 실제로 걸리는지: 차단 함수의 권한이 이 경보·이 계정의 경보 서비스에 주어졌는지 읽어서 확인한다.
  # 같은 이름의 옛 권한이 다른 경보를 가리키면 "이미 있음"으로 넘어갔을 수 있다 → 함수 주소를 열기 전에 멈춘다
  $policy = (Invoke-Aws lambda get-policy --function-name $StopName).Policy | ConvertFrom-Json
  $grant = $policy.Statement | Where-Object { $_.Sid -eq 'AlarmAction' }
  # 조건 값은 연산자(ArnLike·StringEquals 등) 아래에 있다 — 연산자와 상관없이 키로 모아 정확히 비교한다(부분 문자열이면 "-old" 같은 이름도 통과)
  $conditionValues = @{}
  if ($grant -and $grant.Condition) {
    foreach ($operator in $grant.Condition.PSObject.Properties) {
      foreach ($entry in $operator.Value.PSObject.Properties) { $conditionValues[$entry.Name] = [string]$entry.Value }
    }
  }
  if (-not $grant -or $grant.Effect -ne 'Allow' -or $grant.Principal.Service -ne 'lambda.alarms.cloudwatch.amazonaws.com' `
      -or $grant.Action -ne 'lambda:InvokeFunction' `
      -or -not ($conditionValues['AWS:SourceArn'] -ceq $alarmArn) -or -not ($conditionValues['AWS:SourceAccount'] -ceq $account)) {
    throw "$StopName 의 AlarmAction 권한이 기대와 다르다(경보 $alarmArn). aws lambda remove-permission --function-name $StopName --statement-id AlarmAction 뒤 다시 돌린다"
  }
  Write-Host '경보 준비: 호출 수(자동 차단), 비밀 불일치'

  # 8. 함수 주소는 맨 마지막에 연다 — 앞에서 실패해도 자동 차단 없이 열린 함수가 남지 않게(외부 검증 11-29).
  #    인증은 함수 안의 공유 비밀. 공개 호출 권한 두 가지(2025-10부터 둘 다 필요)
  $newUrl = -not (Test-Aws lambda get-function-url-config --function-name $Name)
  if ($newUrl) {
    Invoke-Aws lambda create-function-url-config --function-name $Name --auth-type NONE | Out-Null
  }
  Add-PermissionOnce $Name 'FunctionURLAllowPublicAccess' --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
  Add-PermissionOnce $Name 'FunctionURLInvokeAllowPublicAccess' --action lambda:InvokeFunction --principal '*' --invoked-via-function-url

  # 주소는 화면에 찍지 않는다(배포 기록을 남에게 보여도 주소만 새지 않게). 처음 만들 때만 클립보드로 넘긴다
  if ($newUrl) {
    Set-Clipboard -Value (Invoke-Aws lambda get-function-url-config --function-name $Name).FunctionUrl
    $clipboardUsed = $true
    Read-Host '새 함수 주소를 클립보드에 복사했다 → 서버 .env의 DOMESTIC_ROUTE_URL에 붙여 넣고 Enter(클립보드를 비운다)' | Out-Null
    Set-Clipboard -Value ' '
    $clipboardUsed = $false
  } else {
    Write-Host '함수 주소는 그대로다(서버 .env의 DOMESTIC_ROUTE_URL). 잊었으면 aws lambda get-function-url-config로 본다'
  }
  Write-Host '완료.'
}
finally {
  # Enter 전에 끊어도(Ctrl+C) 비밀이 클립보드에 남지 않게
  if ($clipboardUsed) { Set-Clipboard -Value ' ' }
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}
