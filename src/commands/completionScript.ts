// What `completion bash` prints. It holds no command names, so a new version of the kit needs no new
// script. It runs in the bash 3.2 of macOS and without the bash-completion package.

/** The line that `completion suggest` prints where a file name goes: the shell completes those. */
export const FILES = "<FILE>";

/*
 * COMP_LINE holds the current command alone, also after "cd x &&". The words are joined again as
 * typed, since bash splits them at `:` and `=`, and `head` is the part of the last word before such
 * a break, which bash keeps on the line. `-o nospace` with a space in each finished suggestion needs
 * no compopt, which bash 3.2 lacks; there the script also quotes file names itself.
 */
export const BASH_SCRIPT = `# bash completion of coordination-kit, printed by: coordination-kit completion bash
_coordination_kit() {
  local words word rest typed path space head= line output i
  words=()
  COMPREPLY=()
  rest=\${COMP_LINE:0:COMP_POINT}
  for ((i = 0; i <= COMP_CWORD; i++)); do
    word=\${COMP_WORDS[i]}
    typed=\${rest#"\${rest%%[![:space:]]*}"}
    [[ $typed == "$word"* ]] || word=$typed
    if ((i > 0)) && [[ $typed == "$rest" ]]; then
      words[\${#words[@]} - 1]+=$word
    else
      words+=("$word")
    fi
    rest=\${typed#"$word"}
  done
  word=\${words[\${#words[@]} - 1]}
  path=\${word%%[\\"\\']*}
  for i in : =; do
    line=\${path%"\${path##*"$i"}"}
    if [[ $COMP_WORDBREAKS == *"$i"* && \${#line} -gt \${#head} ]]; then
      head=$line
    fi
  done
  space=" "
  [[ $path == "$word" ]] || space=
  output=$("$1" completion suggest -- "\${words[@]:1}" 2>/dev/null </dev/null) || return 0
  if [[ $output == "${FILES}" ]]; then
    path=$word
    [[ $path != --*=* ]] || path=\${path#*=}
    # The part of the path before a break, which stays on the line.
    head=\${head#"\${word%"$path"}"}
    typed=\${path%%[!\\"\\']*}
    path=\${path#"$typed"}
    i=
    if type compopt >/dev/null 2>&1; then
      compopt -o filenames +o nospace 2>/dev/null
      i=1
    fi
    while IFS= read -r line; do
      [[ -n $line ]] || continue
      if [[ -z $i ]]; then
        rest=" "
        [[ ! -d $line ]] || rest=/
        if [[ -z $typed ]]; then
          line=$(printf %q "\${line#"$head"}")$rest
        elif [[ $line == *[\\"\\'\\\`\\$\\\\!]* ]]; then
          # The shell would read these inside the quotes.
          continue
        elif [[ $rest == / ]]; then
          line=$typed$line/
        else
          line=$typed$line$typed
        fi
      fi
      [[ -z $i ]] || line=\${line#"$head"}
      COMPREPLY+=("$line")
    done <<<"$(compgen -f -- "$path")"
    return 0
  fi
  while IFS= read -r line; do
    case $line in
      "") ;;
      *[:=/]) COMPREPLY+=("\${line#"$head"}") ;;
      *) COMPREPLY+=("\${line#"$head"}$space") ;;
    esac
  done <<<"$output"
}
complete -o nospace -F _coordination_kit coordination-kit
`;
