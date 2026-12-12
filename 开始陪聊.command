#!/bin/zsh -l
set -eu

cd -- "$(dirname -- "$0")"
if [[ "$#" -eq 0 ]]; then
  for app in "$HOME/Applications/微信陪聊.app" "$PWD/发布/项目助手版/微信陪聊.app"; do
    if [[ -f "$app/Contents/Resources/companion/project-service.mjs" ]]; then
      exec /usr/bin/open "$app"
    fi
  done
  exec node server.mjs
fi
umask 077
state_dir="$HOME/Library/Application Support/微信陪聊"
mkdir -p -- "$state_dir"

api_key_file="$state_dir/openai-api-key"
if [[ "${1-}" == '--api-key' || ( "${1-}" != '--link' && -z "${OPENAI_API_KEY-}" && ! -s "$api_key_file" ) ]]; then
  if [[ ! -t 0 ]]; then
    print -u2 '请在终端输入 OpenAI API 密钥，或通过 OPENAI_API_KEY 提供。'
    exit 1
  fi
  print '密钥会保存在这台 Mac 的应用数据目录中。'
  read -rs 'companion_api_key?粘贴 OpenAI API 密钥并回车（输入不会显示）：'
  print
  if [[ "$companion_api_key" != sk-* ]]; then
    print -u2 '输入的内容不像 OpenAI API 密钥。'
    exit 1
  fi
  key_temp=$(mktemp "$state_dir/.openai-api-key.XXXXXX")
  printf '%s\n' "$companion_api_key" > "$key_temp"
  mv -f -- "$key_temp" "$api_key_file"
  unset companion_api_key
  if [[ "${1-}" == '--api-key' ]]; then
    shift
  fi
fi

exec /usr/bin/lockf -k -t 0 "$state_dir/running.lock" node main.mjs "$@"
